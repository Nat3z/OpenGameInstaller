import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute, join, resolve } from 'node:path';
import { type AddonConnection, AddonServer } from '@ogi-sdk/addon-server';
import type {
  AddonDownloadAck,
  AddonDownloadRequest,
  AddonDownloadStatusUpdate,
  AddonNotificationMessage,
  LibraryInfo,
} from '@ogi-sdk/connect';
import {
  AddonCalls,
  Addons,
  Downloads,
  type EngineOutcome,
  Events,
  type FileJob,
  LaunchHooks,
  Library,
  Pipeline,
  Prompts,
  paths,
} from '@ogi-sdk/core';
import { AddonError, formatError, LibraryError } from '@ogi-sdk/errors';
import { Addon } from '@ogi-sdk/executor';
import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import type { AppEvent, Download } from '@ogi-sdk/protocol';
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  Layer,
  Option,
  Schedule,
  Schema,
  Scope,
  Stream,
} from 'effect';
import { addonAdapter, addonCalls, readyAddon } from '../lib/addon-adapter';
import { parseAddonLink } from '../lib/addon-links';
import { addonDeadline, whileAsking } from '../lib/addon-prompts';
import { Database } from '../lib/database-service';
import { Settings } from '../lib/settings-service';
import { notify } from '../lib/umu';

const logger = createLogger(LOGGER_PREFIXES.core);

/** The port older addon SDKs hardcode. */
const LEGACY_ADDON_PORT = 7654;

const DevAddons = Schema.parseJson(
  Schema.Array(Schema.Struct({ secret: Schema.String, path: Schema.String }))
);

/**
 * `ogi dev` names the port and secret its addons dial, so the host serves
 * them on those instead of picking its own. Each dev addon also has its own
 * secret (OGI_DEV_ADDONS), which maps its connection to its checkout.
 */
export const devAddonServer = (
  env: NodeJS.ProcessEnv = process.env
):
  | {
      port: number;
      secret: string;
      addons: readonly { secret: string; path: string }[];
    }
  | undefined => {
  const port = Number(env.OGI_ADDON_SERVER_PORT);
  const secret = env.OGI_ADDON_SERVER_SECRET;
  if (!Number.isInteger(port) || port <= 0 || !secret) return undefined;
  const addons = Schema.decodeUnknownOption(DevAddons)(
    env.OGI_DEV_ADDONS ?? '[]'
  );
  return { port, secret, addons: addons._tag === 'Some' ? addons.value : [] };
};

const Overrides = Schema.parseJson(
  Schema.Record({
    key: Schema.String,
    value: Schema.Record({
      key: Schema.String,
      value: Schema.Union(Schema.String, Schema.Boolean, Schema.Number),
    }),
  })
);

const isLevel = Schema.is(
  Schema.Literal('info', 'success', 'warning', 'error')
);

/**
 * An addon's notification as an app event. Addons may be plain JS, and an
 * event the protocol can't encode would end every client's event feed.
 */
export const toNotification = ({
  id,
  type,
  message,
}: AddonNotificationMessage): Extract<AppEvent, { _tag: 'Notification' }> => ({
  _tag: 'Notification',
  id: id ? String(id) : randomUUID(),
  level: isLevel(type) ? type : 'info',
  message: String(message),
});

const stripAnsi = (text: string): string =>
  text.replace(new RegExp('\\x1b\\[[0-9;]*m', 'g'), '');

/**
 * Starts one installed addon. Resolves with its process and an effect that
 * waits for it to connect, which fails once the process exits before it
 * did. A game launch (`OGI_GAME_LAUNCH`, from a Steam `--game-id`) tells
 * addons which mode they run in.
 */
const startAddon = (
  path: string,
  name: string,
  server: AddonServer,
  port: number
) =>
  Effect.gen(function* () {
    const { scripts } = yield* Addon.Setup.loadAddonConfig(path);
    const secret = randomUUID();
    const addon = new Addon({
      path,
      name,
      scripts,
      port,
      secret,
      gameSpecificLaunch: process.env.OGI_GAME_LAUNCH === '1',
    });
    server.allowSecret(secret);
    // Addon stdout may include credentials. Forward structured notifications only.
    yield* Effect.acquireRelease(
      addon.start(() => {}),
      () => addon.stop().pipe(Effect.ignore)
    );
    // Authentication precedes the manifest. Each process has its own secret,
    // so neither the folder name nor the order of connections matters.
    const connected = Effect.gen(function* () {
      while (addon.getChildProcess()) {
        for (const connection of server.getConnections()) {
          if (connection.secret === secret && connection.configTemplate) {
            connection.filePath = path;
            return connection;
          }
        }
        yield* Effect.sleep('50 millis');
      }
      return yield* new AddonError({
        message: 'Addon exited before connecting',
      });
    });
    return { addon, connected };
  });

/** The running addons, for the host's addon management (`addons-host.ts`). */
export class AddonRuntime extends Context.Tag('AddonRuntime')<
  AddonRuntime,
  {
    readonly server: AddonServer;
    readonly root: string;
    /** False when settings disabled the addon secret check at the last start. */
    readonly securityCheck: Effect.Effect<boolean>;
    /** Settles once the first start of every installed addon is over. */
    readonly started: Effect.Effect<void>;
    /** Stops every addon process, then starts the installed ones again. */
    readonly restart: Effect.Effect<void>;
    /** Runs `effect` with every addon stopped, then starts them again. */
    readonly whileStopped: <A, E>(
      effect: Effect.Effect<A, E>
    ) => Effect.Effect<A, E>;
    /**
     * `whileStopped`, but only if `ready` still holds once the lane is free
     * (none when it doesn't): an update queued behind startup must not cut
     * off what began in the meantime.
     */
    readonly whileStoppedIf: <A, E>(
      ready: Effect.Effect<boolean>,
      effect: Effect.Effect<A, E>
    ) => Effect.Effect<Option.Option<A>, E>;
    /**
     * Folders deleted on purpose (`clean`): while missing they are skipped
     * without a "does not exist" toast.
     */
    readonly cleaned: Set<string>;
  }
>() {}

/** Runs an addon's setup scripts and records them in `installation.log`. */
export const runAddonSetup = (
  path: string,
  name: string,
  notice: string = `Setting up ${name}`
): Effect.Effect<void, AddonError, Events> =>
  Effect.gen(function* () {
    yield* notify('info', notice);
    const { scripts } = yield* Addon.Setup.loadAddonConfig(path);
    const log = yield* new Addon.Setup({
      path,
      name,
      scripts,
    }).collectSetupLog();
    yield* Effect.tryPromise(() =>
      writeFile(join(path, 'installation.log'), stripAnsi(log))
    );
  }).pipe(
    Effect.mapError(
      (cause) =>
        new AddonError({
          message: `Error running setup scripts for ${name}: ${formatError(cause)}`,
          addonName: name,
        })
    )
  );

/**
 * Addon folders to start: each linked addon (its folder under `root`, or a
 * `local:` link's own path). One without `installation.log` was restored
 * from a backup (which skips `node_modules`) or never finished setup, so it
 * sets up first. Unlinked folders never run; missing `cleaned` ones are
 * skipped quietly.
 */
export const installedFolders = (
  root: string,
  links: readonly string[],
  cleaned: Set<string> = new Set()
): Effect.Effect<
  { path: string; name: string; needsSetup: boolean }[],
  never,
  Events
> =>
  Effect.gen(function* () {
    yield* Effect.promise(() => mkdir(root, { recursive: true, mode: 0o700 }));
    const folders = new Map<string, { name: string; needsSetup: boolean }>();
    for (const link of links) {
      let parsed: ReturnType<typeof parseAddonLink>;
      try {
        parsed = parseAddonLink(link);
      } catch {
        continue; // a bad link must not stop every other addon
      }
      const path = resolve(
        parsed.kind === 'local' ? parsed.path : join(root, parsed.addonName)
      );
      if (!existsSync(path)) {
        if (cleaned.has(path)) continue;
        logger.sync.error(`[addons] Addon ${path} does not exist`);
        yield* notify('error', `Addon ${path} does not exist`);
        continue;
      }
      // Installed again since it was cleaned.
      cleaned.delete(path);
      folders.set(path, {
        name: parsed.addonName,
        needsSetup: !existsSync(join(path, 'installation.log')),
      });
    }
    return [...folders].map(([path, folder]) => ({ path, ...folder }));
  });

/**
 * Runs every addon's `launch-app` hook for `stage`. Each addon is made
 * ready first (that retries its configuration, which is what announces its
 * events), bounded so one stuck addon holds up no launch. Each hook runs to
 * the end; the errors of all that failed come back together.
 */
export const runLaunchHooks = (
  connections: Iterable<AddonConnection>,
  libraryInfo: LibraryInfo,
  launchType: 'pre' | 'post',
  ready: (connection: AddonConnection) => Effect.Effect<void> = () =>
    Effect.void
): Effect.Effect<void, LibraryError> =>
  Effect.gen(function* () {
    const all = [...connections];
    yield* Effect.forEach(
      all,
      (connection) =>
        ready(connection).pipe(Effect.timeout('15 seconds'), Effect.ignore),
      { concurrency: 'unbounded', discard: true }
    );
    const hooked = all.filter(
      (connection) =>
        connection.addonInfo?.id &&
        connection.eventsAvailable.includes('launch-app')
    );
    const results = yield* Effect.forEach(
      hooked,
      (connection) => {
        const id = connection.addonInfo!.id;
        return connection.events.launchApp({ libraryInfo, launchType }).pipe(
          Effect.raceFirst(
            addonDeadline(
              id,
              '5 minutes',
              () => new Error(`${id} launch hook timed out`)
            )
          ),
          Effect.flatMap((reply) =>
            reply.statusError
              ? Effect.fail(new Error(reply.statusError))
              : Effect.void
          ),
          Effect.mapError(
            (cause) =>
              `${connection.addonInfo?.name ?? id}: ${formatError(cause)}`
          ),
          Effect.either
        );
      },
      { concurrency: 'unbounded' }
    );
    const errors = results.flatMap((result) =>
      result._tag === 'Left' ? [result.left] : []
    );
    if (errors.length)
      return yield* new LibraryError({
        gameId: libraryInfo.appID,
        message: errors.join('\n'),
      });
  });

/** A private addon server for this profile. Only the core API faces frontends. */
export const addonRuntime = (directory: string) =>
  Layer.scopedContext(
    Effect.gen(function* () {
      const database = yield* Database;
      const prompts = yield* Prompts;
      const events = yield* Events;
      const root = join(directory, 'addons');

      const config = Bun.file(join(directory, 'addon-config.json'));
      const overrides = (yield* Effect.promise(() => config.exists()))
        ? yield* Effect.tryPromise(() => config.text()).pipe(
            Effect.flatMap(Schema.decode(Overrides)),
            Effect.catchAll(() =>
              logger
                .warn(
                  '[addons] Ignoring unreadable or invalid addon-config.json. Expected a map of addon IDs to string, number or boolean settings.'
                )
                .pipe(Effect.as(undefined))
            )
          )
        : undefined;

      // Read again on every (re)start, so the setting applies without a
      // relaunch.
      const readSecurityCheck = database.settings.get.pipe(
        Effect.map((settings) => !settings.disableSecretCheck),
        Effect.orElseSucceed(() => true),
        Effect.tap((enabled) =>
          enabled
            ? Effect.void
            : logger.warn(
                'WARNING Security check is disabled. THIS IS A MAJOR SECURITY RISK.'
              )
        )
      );
      let securityCheck = yield* readSecurityCheck;
      const dev = devAddonServer();
      /** A started addon server on `port` (0 for any) and its http server. */
      const listen = (port: number) =>
        Effect.suspend(() => {
          const http = createServer();
          const server = new AddonServer({
            port,
            secret: dev?.secret,
            localOnly: true,
            securityCheck,
            askInput: (title, description, config, id) =>
              prompts.ask({ _tag: 'Input', title, description, config }).pipe(
                Effect.map((answer) =>
                  answer._tag === 'Input' ? answer.values : {}
                ),
                whileAsking(id)
              ),
          }).extend(http);
          return server.start().pipe(Effect.as({ server, http }));
        });
      // Addons built on ogi-addon before 4.x only ever dial the desktop's
      // port, so take it when free; a second profile falls back to any port.
      // Under `ogi dev` only its port will do: the addon dials nothing else.
      const { server, http } = yield* Effect.acquireRelease(
        dev
          ? listen(dev.port)
          : Effect.orElse(listen(LEGACY_ADDON_PORT), () =>
              logger
                .warn(
                  `[addons] Port ${LEGACY_ADDON_PORT} unavailable. Addons using ogi-addon before 4.x can't connect on another port.`
                )
                .pipe(Effect.zipRight(listen(0)))
            ),
        ({ server }) => server.stop().pipe(Effect.ignore)
      );
      // Dev addons connect on their own; their folder gives the icon.
      for (const { secret } of dev?.addons ?? []) server.allowSecret(secret);
      server.on('connect', (connection) => {
        const path = dev?.addons.find(
          ({ secret }) => secret === connection.secret
        )?.path;
        if (path) connection.filePath = path;
      });
      server.on('notification', (notification) => {
        Effect.runSync(events.publish(toNotification(notification)));
      });
      const toast = (level: 'info' | 'error', message: string) =>
        notify(level, message).pipe(Effect.provideService(Events, events));
      server.on('disconnect', (reason) =>
        Effect.runSync(toast('error', reason))
      );
      const ready = (connection: AddonConnection) =>
        readyAddon(
          server,
          database,
          connection,
          connection.addonInfo && overrides?.[connection.addonInfo.id]
        );
      const address = http.address();
      if (!address || typeof address === 'string')
        throw new Error('Missing addon server port');

      // Addon processes live in their own scope so a restart can swap it.
      let processes = yield* Scope.make();
      /** Each started addon's process by folder, until the next swap. */
      let spawned = new Map<string, { name: string; addon: Addon }>();
      const cleaned = new Set<string>();
      /** Starts the addon in `path`, in the current scope. */
      const spawn = (path: string, name: string) =>
        startAddon(path, name, server, address.port).pipe(
          Effect.tap(({ addon }) => spawned.set(path, { name, addon })),
          Effect.map(({ connected }) => connected),
          Scope.extend(processes)
        );
      const startAll = Effect.gen(function* () {
        const links = yield* database.settings.get.pipe(
          Effect.map((settings) => settings.addons),
          Effect.orElseSucceed((): readonly string[] => [])
        );
        securityCheck = yield* readSecurityCheck;
        server.setSecurityCheck(securityCheck);
        const folders = yield* installedFolders(root, links, cleaned).pipe(
          Effect.provideService(Events, events)
        );
        const crashed = (path: string, name: string) => (error: unknown) =>
          Effect.gen(function* () {
            yield* logger.warn(
              `[addons] Failed to start ${name}: ${formatError(error)}`
            );
            yield* Effect.promise(() =>
              writeFile(
                join(path, 'run-crash.log'),
                stripAnsi(formatError(error))
              ).catch(() => {})
            );
            yield* toast('error', `Error running addon ${name}`);
          });
        // Setups run one at a time (each is a `bun install`), so their
        // progress reaches a window that connected after the first began.
        const setups = folders.filter((folder) => folder.needsSetup).length;
        const setupLane = yield* Effect.makeSemaphore(1);
        let setUp = 0;
        yield* Effect.forEach(
          folders,
          ({ path, name, needsSetup }) =>
            Effect.gen(function* () {
              if (needsSetup)
                yield* setupLane.withPermits(1)(
                  Effect.suspend(() =>
                    runAddonSetup(
                      path,
                      name,
                      `Installing addon dependencies (${++setUp}/${setups}): ${name}`
                    )
                  ).pipe(Effect.provideService(Events, events))
                );
              const connected = yield* spawn(path, name);
              const early = yield* connected.pipe(
                Effect.timeoutOption('10 seconds')
              );
              if (Option.isSome(early)) return yield* ready(early.value);
              // Slow (a cold start, a busy disk): it keeps running and is
              // configured whenever it connects.
              yield* logger.warn(`[addons] ${name} is slow to connect`);
              yield* Effect.forkScoped(
                connected.pipe(
                  Effect.flatMap(ready),
                  Effect.catchAll(crashed(path, name))
                )
              );
            }).pipe(
              Effect.catchAll(crashed(path, name)),
              Scope.extend(processes)
            ),
          { concurrency: 'unbounded', discard: true }
        );
        if (setups > 0) yield* toast('info', 'Addon dependencies installed');
        yield* events.publish({ _tag: 'AddonsStarted' });
        yield* events.publish({ _tag: 'AddonManifestsReady' });
      });
      const closeAll = Effect.suspend(() => Scope.close(processes, Exit.void));
      const devSecrets = new Set(dev?.addons.map(({ secret }) => secret));
      // `closeAll` and a fresh scope in one step, then a (bounded) wait for
      // their sockets to close: an addon starting again before then is turned
      // away as a duplicate id. Swapping first means a wait cut short (a
      // client gone) never leaves the restart a closed scope.
      const stopAll = Effect.suspend(() => {
        const old = [...server.getConnections()].filter(
          (connection) =>
            connection.addonInfo && !devSecrets.has(connection.secret ?? '')
        );
        const closed = Effect.sync(() =>
          old.some((connection) => server.getConnections().has(connection))
        ).pipe(
          Effect.repeat({
            while: (open) => open,
            schedule: Schedule.spaced('50 millis'),
          }),
          Effect.timeoutOption('5 seconds')
        );
        const swap = Effect.uninterruptible(
          Effect.zipRight(
            closeAll,
            Effect.map(Scope.make(), (next) => {
              processes = next;
              spawned = new Map();
            })
          )
        );
        return Effect.zipRight(swap, closed);
      });
      const lane = yield* Effect.makeSemaphore(1);
      // Launch hooks share `gate`; a stop takes all of it, so it waits for
      // the hooks running and they wait out the stop and restart. Nothing
      // in a hook takes the lane, so the two never wait on each other.
      const gate = yield* Effect.makeSemaphore(Number.MAX_SAFE_INTEGER);
      const exclusive = gate.withPermits(Number.MAX_SAFE_INTEGER);
      // The restart runs in its own fiber: as a finalizer it would be
      // uninterruptible, so a connect timeout could never fire, and a caller
      // already interrupted (a client gone) must still get its addons back.
      const scope = yield* Effect.scope;
      const restartAll = Effect.forkIn(
        Effect.interruptible(startAll),
        scope
      ).pipe(Effect.flatMap(Fiber.await));
      const stopped = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.gen(function* () {
          yield* stopAll;
          return yield* effect;
        }).pipe(Effect.ensuring(restartAll));
      const whileStopped = <A, E>(effect: Effect.Effect<A, E>) =>
        lane.withPermits(1)(exclusive(stopped(effect)));
      const whileStoppedIf = <A, E>(
        ready: Effect.Effect<boolean>,
        effect: Effect.Effect<A, E>
      ) =>
        lane.withPermits(1)(
          exclusive(
            Effect.flatMap(ready, (ok) =>
              ok ? Effect.asSome(stopped(effect)) : Effect.succeedNone
            )
          )
        );
      const restart = whileStopped(Effect.void);
      yield* Effect.addFinalizer(() => closeAll);
      // In the background: a restored addon's setup (`bun install`) can take
      // minutes, and the host must publish its endpoint long before. The lane
      // queues updates and restarts behind it.
      const started = yield* Deferred.make<void>();
      yield* Effect.forkScoped(
        lane
          .withPermits(1)(startAll)
          .pipe(Effect.ensuring(Deferred.succeed(started, undefined)))
      );
      const startup = Deferred.await(started);
      // One at a time, so two hook runs never start the same addon twice.
      const respawning = yield* Effect.makeSemaphore(1);
      /**
       * Starts again every addon whose process is gone (it crashed while a
       * game ran), each waiting a bounded time for its manifest, so its
       * hooks (a save backup) still run.
       */
      const respawn = respawning.withPermits(1)(
        Effect.suspend(() =>
          Effect.forEach(
            [...spawned].filter(([, { addon }]) => !addon.getChildProcess()),
            ([path, { name }]) =>
              Effect.gen(function* () {
                yield* logger.warn(`[addons] Restarting ${name} for its hooks`);
                const connected = yield* spawn(path, name);
                // `runLaunchHooks` configures it, like every other addon.
                yield* connected.pipe(Effect.timeoutOption('30 seconds'));
              }).pipe(
                // Quietly: a broken addon must not toast on every launch.
                Effect.catchAll((error) =>
                  logger.warn(`[addons] Could not restart ${name}`, error)
                )
              ),
            { concurrency: 'unbounded', discard: true }
          )
        )
      );
      /** Runs `effect` at once for a connected addon, else after startup. */
      const once = <A, E>(id: string, effect: Effect.Effect<A, E>) =>
        Effect.suspend(() =>
          server.getClient(id) ? effect : Effect.zipRight(startup, effect)
        );

      const lookup = (id: string) =>
        once(
          id,
          Effect.suspend(() => {
            const connection = server.getClient(id);
            if (!connection)
              return Effect.fail(
                new AddonError({ message: `Addon ${id} is not running` })
              );
            return ready(connection).pipe(Effect.as(connection));
          })
        );
      const adapter = addonAdapter(() => server, database, root);
      return Context.make(Addons, {
        ...adapter,
        // A window opening during startup still sees the addons that start
        // in time; one being set up shows up with `AddonsStarted`.
        list: startup.pipe(
          Effect.timeoutOption('15 seconds'),
          Effect.zipRight(adapter.list)
        ),
        describe: (id) => once(id, adapter.describe(id)),
        call: (id, event, args) => once(id, adapter.call(id, event, args)),
      }).pipe(
        Context.add(AddonRuntime, {
          server,
          root,
          securityCheck: Effect.sync(() => securityCheck),
          started: startup,
          restart,
          whileStopped,
          whileStoppedIf,
          cleaned,
        }),
        Context.add(AddonCalls, addonCalls(lookup)),
        Context.add(LaunchHooks, {
          // Every addon's hooks (a save restore, say), so not before they
          // have all started, nor while a stop has them down.
          run: (libraryInfo, launchType) =>
            Effect.zipRight(
              startup,
              gate.withPermits(1)(
                Effect.zipRight(
                  respawn,
                  Effect.suspend(() =>
                    runLaunchHooks(
                      server.getConnections(),
                      libraryInfo,
                      launchType,
                      ready
                    )
                  )
                )
              )
            ),
        })
      );
    })
  );

const toAddonStatus = (
  status: string
): 'queued' | 'downloading' | 'paused' | undefined =>
  status === 'queued' || status === 'paused'
    ? status
    : status === 'downloading' || status === 'merging'
      ? 'downloading'
      : undefined;

/**
 * `addon.download()`: an addon's raw files go through the pipeline's
 * `enqueueFiles` (the same one-transfer lane and card as any download), and
 * its progress and status go back to the addon. Relative paths land under the
 * download location, absolute ones where the addon says; an addon's
 * downloads stop when it disconnects.
 */
export const addonDownloads = Layer.scopedDiscard(
  Effect.gen(function* () {
    const { server } = yield* AddonRuntime;
    const pipeline = yield* Pipeline;
    const downloads = yield* Downloads;
    const library = yield* Library;
    const settings = yield* Settings;
    const run = yield* FiberSet.makeRuntime<never>();
    /** Download ids each addon started and that are still running. */
    const owned = new Map<string, Set<string>>();
    const send = (addonID: string, update: AddonDownloadStatusUpdate) =>
      server.sendDownloadStatus(addonID, update);

    /**
     * Forwards the card's progress and status until the transfer ends. Runs
     * after the ack: the addon only knows the id from then on.
     */
    const follow = (
      addonID: string,
      id: string,
      done: Effect.Effect<EngineOutcome>
    ) =>
      Effect.gen(function* () {
        let last: string | undefined;
        let place: number | undefined;
        const forward = (download: Download) =>
          Effect.gen(function* () {
            const status = toAddonStatus(download.status);
            if (status && status !== last) {
              last = status;
              yield* send(addonID, { id, kind: 'status', status });
            }
            // A queued one hears its place move up the lane too.
            const moved = download.queuePosition !== place;
            place = download.queuePosition;
            if (status === 'downloading' || (status === 'queued' && moved))
              yield* send(addonID, {
                id,
                kind: 'progress',
                progress: download.progress,
                downloadSpeed: download.speed,
                queuePosition: download.queuePosition,
                part: download.part,
                totalParts: download.totalParts,
              });
          });
        const { snapshot, updates } = yield* downloads.watch;
        const now = snapshot.find((download) => download.id === id);
        if (now) yield* forward(now);
        const watcher = yield* updates.pipe(
          Stream.filter(
            (change) => change._tag === 'Upsert' && change.download.id === id
          ),
          Stream.runForEach((change) =>
            change._tag === 'Upsert' ? forward(change.download) : Effect.void
          ),
          Effect.forkScoped
        );
        const outcome = yield* done;
        yield* Fiber.interrupt(watcher);
        yield* send(
          addonID,
          outcome._tag === 'Completed'
            ? { id, kind: 'status', status: 'completed' }
            : outcome._tag === 'Failed'
              ? { id, kind: 'status', status: 'error', error: outcome.error }
              : { id, kind: 'status', status: 'cancelled' }
        );
      }).pipe(
        Effect.scoped,
        Effect.ensuring(Effect.sync(() => owned.get(addonID)?.delete(id)))
      );

    const start = (addonID: string, request: AddonDownloadRequest) =>
      Effect.gen(function* () {
        if (!request?.files?.length)
          return yield* Effect.fail(
            'download request must include at least one file'
          );
        for (const file of request.files) {
          if (typeof file?.path !== 'string')
            return yield* Effect.fail('download file path is invalid');
          const protocol = URL.canParse(file.link)
            ? new URL(file.link).protocol
            : '';
          if (protocol !== 'http:' && protocol !== 'https:')
            return yield* Effect.fail('download links must use http(s)');
        }
        const { fileDownloadLocation } = yield* settings.get;
        const files: FileJob[] = request.files.map((file) => {
          const parts = file.path
            .split(/[/\\]+/)
            .filter((part) => part && part !== '.' && part !== '..')
            .map(paths.sanitizeSegment);
          // Addons are trusted code running as the user: an absolute path
          // is theirs to pick, anywhere.
          return isAbsolute(file.path)
            ? {
                link: file.link,
                headers: file.headers,
                path: file.path,
                trusted: true,
              }
            : {
                link: file.link,
                headers: file.headers,
                path: resolve(
                  fileDownloadLocation,
                  ...(parts.length ? parts : ['download'])
                ),
              };
        });
        const game = request.appID
          ? yield* library
              .get(request.appID)
              .pipe(Effect.orElseSucceed(() => null))
          : null;
        // Gone while this was being set up: nobody would hear back.
        if (!server.getClient(addonID))
          return yield* Effect.fail('addon disconnected');
        const { id, queuePosition, done } = yield* pipeline.enqueueFiles({
          name: request.name,
          addonSource: addonID,
          appID: request.appID,
          capsuleImage: request.capsuleImage ?? game?.capsuleImage,
          coverImage: game?.coverImage,
          files,
        });
        const mine = owned.get(addonID) ?? new Set<string>();
        mine.add(id);
        owned.set(addonID, mine);
        return { id, queuePosition, done };
      });

    const cancel = (addonID: string, id: string) => {
      if (owned.get(addonID)?.has(id))
        run(pipeline.cancel(id).pipe(Effect.ignore));
    };
    server.on('download-request', (addonID, request, reply) =>
      run(
        Effect.gen(function* () {
          const answer = (ack: AddonDownloadAck) =>
            Effect.tryPromise(async () => reply(ack)).pipe(Effect.ignore);
          const started = yield* Effect.either(start(addonID, request));
          if (started._tag === 'Left') {
            const error = started.left;
            return yield* answer({
              error: typeof error === 'string' ? error : formatError(error),
            });
          }
          const { id, queuePosition, done } = started.right;
          yield* answer({ id, queuePosition });
          yield* follow(addonID, id, done);
        })
      )
    );
    server.on('download-action', (addonID, id, action) => {
      if (action === 'abort') cancel(addonID, id);
    });
    server.on('addon-disconnect', (addonID) => {
      for (const id of owned.get(addonID) ?? []) cancel(addonID, id);
      owned.delete(addonID);
    });
  })
);
