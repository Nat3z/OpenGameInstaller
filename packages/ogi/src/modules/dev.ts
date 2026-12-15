import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { basename, join, relative, sep } from 'node:path';
import { cwd } from 'node:process';
import { styleText } from 'node:util';
import { FileSystem } from '@effect/platform';
import { PlatformError } from '@effect/platform/Error';
import type { ReleaseChannel } from '@ogi/update-channel';
import type { AddonServer } from '@ogi-sdk/addon-server';
import { Addon, type AddonFileConfiguration } from '@ogi-sdk/executor';
import {
  Console,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Schedule,
} from 'effect';
import { Scope } from 'effect/Scope';
import semver from 'semver';
import { CompileAddonJSON } from 'src/config/compile';
import { loadConfigurator } from '../config/configure';
import OgiMaker from '../lib';
import { LaunchTool } from './launch';
import { LogViews } from './log-views';

/**
 * Releases before 5.0 have no Bun host, so they ignore OGI_ADDON_SERVER_*
 * and `ogi dev` hosts the addon server itself, as it used to. The installed
 * build says which it is; this guesses from the tag when it can't (an
 * AppImage), counting 5.0 prereleases as hosts.
 */
export const hostsOwnAddonServer = (tag: string): boolean => {
  const version: string | null = semver.valid(semver.clean(tag));
  return (
    version === null ||
    semver.satisfies(version, '>=5.0.0-0', { includePrerelease: true })
  );
};

export default function DevCommand({
  securityKey,
  port,
  entranceMessage,
  watch,
  from,
  version,
  channel,
}: {
  securityKey?: string;
  port: number;
  entranceMessage: (_: string) => Effect.Effect<void>;
  watch: boolean;
  /** Local build to launch instead of a release. */
  from?: string;
  /** Release tag to launch, e.g. `local` for the last `--from` build. */
  version?: string;
  /** Channel to take the newest release from when no version is given. */
  channel: ReleaseChannel;
}) {
  return Effect.gen(function* () {
    yield* entranceMessage('dev');
    const fs = yield* FileSystem.FileSystem;
    const currentDir = cwd();

    const packageJsonPath = `${currentDir}/package.json`;
    const packageJsonContent = yield* fs.readFileString(packageJsonPath);
    const packageJson = yield* Effect.try({
      try: () => JSON.parse(packageJsonContent) as { name?: string },
      catch: (error) => String(error),
    }).pipe(
      Effect.catchAll((error) =>
        Console.error('Failed to parse package.json:', error).pipe(
          Effect.as(undefined)
        )
      )
    );
    if (packageJson === undefined) {
      process.exit(1);
    }

    // check if a configurator for builds with dev exists
    const configuratorPath = `${currentDir}/ogi.config.js`;

    let extraInfo = {
      addons: [] as string[],
      ignoredWatchFiles: [] as string[],
    };
    if (yield* fs.exists(configuratorPath)) {
      const loadedConfig = yield* loadConfigurator(configuratorPath).pipe(
        Effect.catchAll((error) =>
          Console.error(styleText(['red'], error.message)).pipe(
            Effect.andThen(Effect.sync(() => process.exit(1)))
          )
        )
      );
      // compile with compiler first if 'compile' is set true
      if (loadedConfig.compile) {
        yield* Console.log(styleText('bold', 'Compiling addon.json...'));
        const compiler = new CompileAddonJSON(loadedConfig);
        yield* compiler
          .compile(false)
          .pipe(
            Effect.andThen((s) =>
              fs.writeFileString(`${currentDir}/addon.json`, s)
            )
          );
      }
      if (loadedConfig.addons) {
        extraInfo.addons = loadedConfig.addons;
      }
      if (loadedConfig.ignoredWatchFiles) {
        extraInfo.ignoredWatchFiles = loadedConfig.ignoredWatchFiles;
      }
    }

    // read after compiling so it's fresh; the executor's schema guarantees scripts.run
    const addonJson: AddonFileConfiguration =
      yield* Addon.Setup.loadAddonConfig(currentDir).pipe(
        Effect.catchAll((error) =>
          Console.error(error.message).pipe(
            Effect.andThen(Effect.sync(() => process.exit(1)))
          )
        )
      );

    // a fresh secret each run, so nothing else can claim a reloading addon's id
    const secret: string = securityKey || randomUUID();
    // get name of the parent directory for the addon
    const addonName = packageJson.name || basename(currentDir);
    const addon = new Addon({
      port,
      // each addon gets its own secret, so its connection maps back to it
      secret: randomUUID(),
      name: addonName,
      path: currentDir,
      scripts: addonJson.scripts,
    });

    // pre-requisites get their own view so they don't bury the addon's logs
    const views = new LogViews(
      extraInfo.addons.length > 0
        ? ['addon', 'prereqs', 'app']
        : ['addon', 'app']
    );

    // pre-requisites are cached per project, keyed by a hash of its path
    const projectHash: string = createHash('sha256')
      .update(currentDir)
      .digest('hex');
    const addonsDirectory: string = join(
      homedir(),
      '.ogi',
      'cache',
      projectHash
    );
    // now, for each sideloaded addon, setup and build it
    let stagedAddons = yield* Effect.forEach(extraInfo.addons, (addonUrl) =>
      Effect.gen(function* () {
        const addonName: string = basename(addonUrl, '.git');
        // keyed by url too, so `a/addon` and `b/addon` don't share a checkout
        const urlHash: string = createHash('sha256')
          .update(addonUrl)
          .digest('hex')
          .slice(0, 8);
        const addonPath: string = join(
          addonsDirectory,
          `${addonName}-${urlHash}`
        );

        const addonSetupTool = new Addon.Git({
          path: addonPath,
        });

        let needsReSetup = false;

        // an interrupted clone leaves a directory without a commit, so redo it
        if (
          (yield* fs.exists(addonPath)) &&
          !(yield* addonSetupTool.getCurrentHash().pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false)
          ))
        )
          yield* fs.remove(addonPath, { recursive: true });

        if (!(yield* fs.exists(addonPath))) {
          yield* Console.log(
            styleText(
              ['yellow', 'bold'],
              `Installing addon ${addonName} (${addonUrl})...`
            )
          );
          yield* fs.makeDirectory(addonsDirectory, {
            recursive: true,
          });
          yield* addonSetupTool.clone(addonUrl);
          needsReSetup = true;
        }
        // otherwise, update the addon
        else {
          // a failed pull (offline, dirty tree) keeps the current checkout
          const firstHash = yield* addonSetupTool.getCurrentHash();
          yield* addonSetupTool
            .pull()
            .pipe(
              Effect.catchAll((error) =>
                Console.warn(
                  styleText(
                    ['red', 'bold'],
                    `Couldn't update ${addonName}, using the current checkout: ${error.message}`
                  )
                )
              )
            );
          const secondHash = yield* addonSetupTool.getCurrentHash();
          needsReSetup = firstHash !== secondHash;
        }

        // validated addon.json, so scripts.run is guaranteed
        const { scripts } = yield* Addon.Setup.loadAddonConfig(addonPath);
        const addonToSetup = new Addon.Setup({
          path: addonPath,
          name: addonName,
          scripts,
        });
        // installation.log marks a finished setup, same as the app
        if (needsReSetup || !(yield* addonToSetup.isInstalled())) {
          yield* Console.log(
            styleText(['yellow', 'bold'], `Setting up addon ${addonName}...`)
          );
          yield* addonToSetup.runSetup();
        }

        return yield* Effect.succeed(
          new Addon({
            name: addonName,
            path: addonPath,
            port,
            scripts,
            secret: randomUUID(),
          })
        );
      })
    );

    // aborting kills the running addon without ending dev
    let controller: AbortController | undefined;
    const stopAddon: Effect.Effect<void> = Effect.sync(() =>
      controller?.abort()
    ).pipe(Effect.andThen(addon.stop()), Effect.ignore);
    // pre-requisites only stop when dev ends, not on reloads
    // set once the gui launches, so an addon exit can close it
    let gui: Fiber.RuntimeFiber<unknown, unknown> | undefined;
    const stopAll: Effect.Effect<void> = stopAddon.pipe(
      Effect.andThen(
        Effect.forEach(stagedAddons, (prereq) => prereq.stop(), {
          discard: true,
        })
      ),
      Effect.ignore
    );
    // finalizers run in reverse, so on ctrl+c this runs after the gui closes
    yield* Effect.addFinalizer(() => stopAll);

    // only set for older apps, where ogi hosts the addon server itself
    let server: AddonServer | undefined;
    // addon secret -> path, so the gui can read each addon's addon.json (e.g. the icon)
    const addonPaths = new Map<string, string>();
    // addon secret -> its pending connection
    const connections = new Map<string, Deferred.Deferred<void>>();

    /**
     * Registers an addon's secret and path before it spawns. Wait on the
     * result once it spawns to hold until it connects. The app's own host
     * maps connections itself, so then there's nothing to wait on.
     */
    function claimConnection(
      addon: Addon
    ): Effect.Effect<(child: ChildProcess) => Effect.Effect<void>> {
      return Effect.gen(function* () {
        if (!server) return () => Effect.void;
        const { secret, path } = addon.config;
        const connected = yield* Deferred.make<void>();
        server.allowSecret(secret);
        addonPaths.set(secret, path);
        connections.set(secret, connected);
        return (child: ChildProcess) => {
          // an addon that exits or never connects shouldn't hold up dev
          child.once('exit', () => Deferred.unsafeDone(connected, Exit.void));
          return Deferred.await(connected).pipe(
            Effect.timeout(Duration.seconds(10)),
            Effect.ignore
          );
        };
      });
    }

    // startAddon loop with abort controller when the addon is signaled to restart
    function startAddon(): Effect.Effect<AbortController, Error> {
      return Effect.gen(function* () {
        const aborter = new AbortController();
        const connected = yield* claimConnection(addon);
        // start() resolves once the process spawns, so keep ogi alive until the
        // addon exits
        yield* addon.start((data) => views.write('addon', data));
        const child = addon.getChildProcess();
        if (!child)
          return yield* Effect.fail(new Error('Missing child process'));

        // the next start() or stopAddon stops the process through the executor,
        // which also takes down the shell wrapping it on windows
        aborter.signal.addEventListener('abort', () => {
          server?.emit('notification', {
            message: 'Restarting Addon...',
            id: 'restart-addon-hmr',
            type: 'warning',
          });
        });

        // a missing executable only fails after spawn, as an error with no exit
        let ended: boolean = false;
        const onEnd = (reason: string, code: number): void => {
          if (ended || aborter.signal.aborted) return;
          ended = true;
          // in watch mode, the next change restarts it
          if (watch) {
            views.write(
              'addon',
              styleText(
                ['red'],
                `Addon exited (${reason}), waiting for changes...\n`
              )
            );
            return;
          }
          // process.exit skips finalizers, so close the gui and clean up first
          Effect.runFork(
            Effect.suspend(() =>
              gui ? Fiber.interrupt(gui) : Effect.void
            ).pipe(
              Effect.andThen(Console.error(`Addon exited (${reason})`)),
              Effect.andThen(stopAll),
              Effect.andThen(Effect.sync(() => process.exit(code)))
            )
          );
        };
        child.on('exit', (code, signal) =>
          onEnd(String(code ?? signal), code ?? 1)
        );
        child.on('error', (error) => onEnd(error.message, 1));

        yield* connected(child);
        return yield* Effect.succeed(aborter);
      });
    }

    // launch ogi gui for development, installing or updating the release if needed
    const launch = new LaunchTool();
    const tag = yield* launch.resolve({
      from,
      version,
      channel,
      offline: false,
    });

    // host the addon server for the gui, listening before the addon connects
    const serveAddons: Effect.Effect<void, Error> = Effect.gen(function* () {
      const ogiBuilder = new OgiMaker();
      // only this machine's gui and addons should reach a dev server
      const started: AddonServer = yield* Effect.tryPromise({
        try: () => ogiBuilder.start(port, true, secret, true),
        catch: (cause) => new Error((cause as Error).message),
      });
      server = started;
      started.on('connect', (connection) => {
        const secret: string | undefined = connection.secret;
        const path: string | undefined = secret && addonPaths.get(secret);
        if (!secret || !path) return;
        connection.filePath = path;
        const connected = connections.get(secret);
        connections.delete(secret);
        if (connected) Deferred.unsafeDone(connected, Exit.void);
      });
    });

    // undefined when the build can't be inspected (an AppImage): then the
    // tag is only a guess, checked against the app's /health below
    const known: boolean | undefined = yield* launch.hasHost(tag);
    const hosted: boolean = known ?? hostsOwnAddonServer(tag);
    const portFree: Effect.Effect<void, Error> = Effect.async<void, Error>(
      (resume) => {
        const probe = createServer()
          .once('error', () =>
            resume(Effect.fail(new Error(`Port ${port} is already in use`)))
          )
          .listen(port, () => probe.close(() => resume(Effect.void)));
      }
    );
    // the app's host binds `port`; anything already on it (e.g. a running
    // desktop app) would get the addon instead
    if (hosted) yield* portFree;
    else yield* serveAddons;

    views.show('addon');
    // closing the gui stops the addon and ends dev; interrupting it kills the gui
    gui = yield* launch
      .launch(
        tag,
        false, // no self-run server
        true, // online is enabled
        true, // skip OOBE
        {
          port,
          secret,
          // the app's host maps each addon's connection to its folder
          addons: [addon, ...stagedAddons].map(({ config }) => ({
            secret: config.secret,
            path: config.path,
          })),
        },
        (data) => views.write('app', data)
      )
      .pipe(
        // a gui killed by a signal fails instead of returning an exit code
        Effect.catchAll((error) =>
          Console.error(error.message).pipe(Effect.as(1))
        ),
        Effect.flatMap((code) =>
          stopAll.pipe(Effect.andThen(() => process.exit(code)))
        ),
        Effect.forkScoped
      );

    // addons dial once and don't retry, so wait until the host is listening.
    // A guessed host that stays silent is most likely an older app after
    // all, so ogi serves the addons itself, as it does for those, but only
    // while the port is still free (a slow host may have bound it after all).
    if (hosted) {
      const healthy: Effect.Effect<void, Error> = Effect.tryPromise(() =>
        fetch(`http://127.0.0.1:${port}/health`).then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
        })
      ).pipe(Effect.retry(Schedule.spaced(Duration.millis(250))));
      const silent: Error = new Error(
        `The app's addon server never listened on port ${port}`
      );
      if (known === undefined)
        yield* healthy.pipe(
          Effect.timeoutFail({
            duration: Duration.seconds(30),
            onTimeout: () => silent,
          }),
          Effect.catchAll(() =>
            Console.warn(
              `No Bun host answered on port ${port}; serving addons from ogi instead.`
            ).pipe(Effect.andThen(portFree), Effect.andThen(serveAddons))
          )
        );
      else
        yield* healthy.pipe(
          Effect.timeoutFail({
            duration: Duration.minutes(2),
            onTimeout: () => silent,
          })
        );
    }

    // ignored paths are relative to the addon root, e.g. `dist` or `src/generated`
    const ignoredWatchPaths: string[] = extraInfo.ignoredWatchFiles.map(
      (path) =>
        path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
    );
    function isIgnored(path: string): boolean {
      const rel: string = relative(currentDir, path).split(sep).join('/');
      return ignoredWatchPaths.some(
        (ignored) => rel === ignored || rel.startsWith(`${ignored}/`)
      );
    }

    // watch when the addon changes (e.g., look for changes on disk)
    const watchAddon = Effect.gen(function* () {
      // [file name]: file modification time
      let files: Record<string, number> = {};

      function fileMods(original: Record<string, number>) {
        return Effect.gen(function* () {
          const changes: `${'+' | '~' | '-'}${string}`[] = [];

          const files: Record<string, number> = {};
          // real paths scanned, so a symlink to an ancestor isn't followed forever
          const visited = new Set<string>();
          // entries removed mid-scan are skipped instead of ending watch mode
          const unlessRemoved = <A>(
            effect: Effect.Effect<A, PlatformError>
          ): Effect.Effect<A | undefined, PlatformError> =>
            effect.pipe(
              Effect.catchIf(
                (error) =>
                  error._tag === 'SystemError' && error.reason === 'NotFound',
                () => Effect.succeed(undefined)
              )
            );
          function nest(
            dir: string
          ): Effect.Effect<void, PlatformError, Scope> {
            return Effect.gen(function* () {
              const real = yield* unlessRemoved(fs.realPath(dir));
              if (real === undefined || visited.has(real)) return;
              visited.add(real);
              const entries =
                (yield* unlessRemoved(fs.readDirectory(dir))) ?? [];
              for (const entry of entries) {
                const key = `${dir}/${entry}`;
                if (
                  entry.startsWith('node_modules') ||
                  entry.startsWith('.') ||
                  isIgnored(key)
                )
                  continue;

                const stat = yield* unlessRemoved(fs.stat(key));
                if (stat === undefined) continue;
                // check if is directory
                if (stat.type === 'Directory') yield* nest(key);

                if (stat.mtime._tag === 'Some') {
                  if (
                    original[key] !== undefined &&
                    original[key] !== stat.mtime.value.getTime()
                  ) {
                    changes.push(`~${key}`);
                  } else if (!(key in original)) {
                    changes.push(`+${key}`);
                  }
                  files[key] = stat.mtime.value.getTime();
                }
              }

              return yield* Effect.succeed(void 0);
            });
          }
          yield* nest(currentDir);
          for (const key of Object.keys(original))
            if (!(key in files)) changes.push(`-${key}`);

          return yield* Effect.succeed({ files, changes });
        });
      }
      const result = yield* fileMods({});
      files = result.files;

      while (true) {
        // look for changes on disk and mark as +, ~ or -
        if (controller && !controller.signal.aborted) {
          const { files: newFiles, changes } = yield* fileMods(files);
          files = newFiles;

          if (changes.length > 0) {
            views.clear('addon');
            views.write(
              'addon',
              `Staged ${changes.length} change${changes.length !== 1 ? 's' : ''}\n`
            );
            for (const change of changes) {
              const ticker = change.at(0)! as '~' | '+' | '-';
              const str = change.slice(1).slice(currentDir.length + 1);
              views.write(
                'addon',
                styleText(
                  [
                    ticker === '~'
                      ? 'yellow'
                      : ticker === '+'
                        ? 'green'
                        : 'red',
                  ],
                  ticker + ' ' + str
                ) + '\n'
              );

              if (str === 'ogi.config.js') {
                views.write(
                  'addon',
                  styleText(['green'], 'Recompiling ogi.config.js...\n')
                );
                // recompile on changes to ogi.config.js; a broken config
                // mid-edit is reported and watching carries on
                yield* loadConfigurator(configuratorPath).pipe(
                  Effect.flatMap((loadedConfig) =>
                    loadedConfig.compile
                      ? new CompileAddonJSON(loadedConfig)
                          .compile(false)
                          .pipe(
                            Effect.flatMap((s) =>
                              fs.writeFileString(`${currentDir}/addon.json`, s)
                            )
                          )
                      : Effect.void
                  ),
                  Effect.catchAll((error) =>
                    Effect.sync(() =>
                      views.write(
                        'addon',
                        styleText(
                          ['red'],
                          `Recompile failed: ${error.message}\n`
                        )
                      )
                    )
                  )
                );
              }
            }
            controller.abort('changes staged');
          }

          // every 250ms check if there is a change staged
          yield* Effect.sleep(Duration.millis(250));
          continue;
        }
        controller = yield* startAddon();
      }
    });

    // start pre-requisite addons, waiting for each to connect to ogi's own server
    // prefix each line, since every pre-requisite shares one view
    yield* Effect.forEach(
      stagedAddons,
      (prereq) =>
        Effect.gen(function* () {
          const connected = yield* claimConnection(prereq);
          const prefix: string = styleText(
            ['gray'],
            `[${prereq.config.name}] `
          );
          // chunks can end mid-line, so hold the partial line for the next one
          let partial: string = '';
          yield* prereq.start((data) => {
            const lines: string[] = (partial + data.toString()).split('\n');
            partial = lines.pop()!;
            if (lines.length === 0) return;
            return views.write(
              'prereqs',
              lines.map((line) => `${prefix}${line}\n`).join('')
            );
          });
          const child = prereq.getChildProcess();
          if (child) yield* connected(child);
        }),
      { discard: true }
    );

    // runs until ctrl+c, then the scope stops the gui and addon
    yield* Effect.raceFirst(
      watch
        ? watchAddon
        : startAddon().pipe(
            Effect.andThen((aborter) => {
              controller = aborter;
            }),
            Effect.andThen(Effect.never)
          ),
      views.keys()
    );
  }).pipe(
    Effect.scoped,
    // the addon server keeps the process alive, so exit once cleaned up
    Effect.andThen(() => process.exit(130))
  );
}
