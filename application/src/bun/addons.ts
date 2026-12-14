import { randomUUID } from 'node:crypto';
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { type AddonConnection, AddonServer } from '@ogi-sdk/addon-server';
import {
  AddonCalls,
  Addons,
  Events,
  LaunchHooks,
  Prompts,
} from '@ogi-sdk/core';
import { AddonError, formatError, LibraryError } from '@ogi-sdk/errors';
import { Addon } from '@ogi-sdk/executor';
import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import { Context, Effect, Exit, Layer, Schema, Scope } from 'effect';
import { addonAdapter, addonCalls, readyAddon } from '../lib/addon-adapter';
import { parseAddonLink } from '../lib/addon-links';
import { addonDeadline, whileAsking } from '../lib/addon-prompts';
import { Database } from '../lib/database-service';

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

// An addon without `installation.log` (fresh restore, interrupted install)
// runs its setup scripts once before it starts.
const startAddon = (
  path: string,
  name: string,
  server: AddonServer,
  port: number
) =>
  Effect.gen(function* () {
    const { scripts } = yield* Addon.Setup.loadAddonConfig(path);
    const setup = new Addon.Setup({ path, name, scripts });
    if (!(yield* setup.isInstalled())) {
      logger.sync.info(`[addons] Setting up ${name}`);
      const log = yield* setup.collectSetupLog();
      yield* Effect.tryPromise(() =>
        writeFile(
          join(path, 'installation.log'),
          log.replace(new RegExp('\\x1b\\[[0-9;]*m', 'g'), '')
        )
      );
    }
    const secret = randomUUID();
    const addon = new Addon({ path, name, scripts, port, secret });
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
    return yield* connected.pipe(
      Effect.timeout('10 seconds'),
      Effect.onError(() => addon.stop().pipe(Effect.ignore))
    );
  });

/** The running addons, for the host's addon management (`addons-host.ts`). */
export class AddonRuntime extends Context.Tag('AddonRuntime')<
  AddonRuntime,
  {
    readonly server: AddonServer;
    readonly root: string;
    /** False when settings disable the addon secret check. */
    readonly securityCheck: boolean;
    /** Stops every addon process, then starts the installed ones again. */
    readonly restart: Effect.Effect<void>;
    /** Runs `effect` with every addon stopped, then starts them again. */
    readonly whileStopped: <A, E>(
      effect: Effect.Effect<A, E>
    ) => Effect.Effect<A, E>;
  }
>() {}

/**
 * Addon folders to start: every folder under `root` (following links, e.g. a
 * dev checkout) plus each `local:` link in settings, which live elsewhere.
 */
const installedFolders = (root: string, links: readonly string[]) =>
  Effect.tryPromise(async () => {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const folders = new Map<string, string>();
    for (const entry of await readdir(root)) {
      if (entry.startsWith('.')) continue;
      const info = await stat(join(root, entry)).catch(() => null);
      if (!info) logger.sync.warn(`[addons] Skipped broken link ${entry}`);
      else if (info.isDirectory()) folders.set(resolve(root, entry), entry);
    }
    for (const link of links) {
      let parsed: ReturnType<typeof parseAddonLink>;
      try {
        parsed = parseAddonLink(link);
      } catch {
        continue; // a bad link must not stop every other addon
      }
      if (parsed.kind !== 'local') continue;
      const info = await stat(parsed.path).catch(() => null);
      if (info?.isDirectory())
        folders.set(resolve(parsed.path), parsed.addonName);
      else logger.sync.warn(`[addons] Local addon ${parsed.path} is missing`);
    }
    return [...folders].map(([path, name]) => ({ path, name }));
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
            Effect.mapError(
              () =>
                new Error(
                  'Could not load addon-config.json. Expected a map of addon IDs to string, number or boolean settings.'
                )
            )
          )
        : undefined;

      // Read once: the addon server is built with it and lives for the host.
      const securityCheck = !(yield* database.settings.get.pipe(
        Effect.map((settings) => settings.disableSecretCheck),
        Effect.orElseSucceed(() => false)
      ));
      if (!securityCheck)
        logger.sync.warn(
          'WARNING Security check is disabled. THIS IS A MAJOR SECURITY RISK.'
        );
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
      // Addons built on ogi-addon before 3.x only ever dial the desktop's
      // port, so take it when free; a second profile falls back to any port.
      // Under `ogi dev` only its port will do: the addon dials nothing else.
      const { server, http } = yield* Effect.acquireRelease(
        dev
          ? listen(dev.port)
          : Effect.orElse(listen(LEGACY_ADDON_PORT), () => listen(0)),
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
      server.on('notification', ({ id, type, message }) => {
        Effect.runSync(
          events.publish({ _tag: 'Notification', id, level: type, message })
        );
      });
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
      const startAll = Effect.gen(function* () {
        const links = yield* database.settings.get.pipe(
          Effect.map((settings) => settings.addons),
          Effect.orElseSucceed((): readonly string[] => [])
        );
        const folders = yield* installedFolders(root, links).pipe(Effect.orDie);
        yield* Effect.forEach(
          folders,
          ({ path, name }) =>
            startAddon(path, name, server, address.port).pipe(
              Effect.flatMap(ready),
              Effect.catchAll((error) =>
                logger.warn(`[addons] Skipped ${name}: ${formatError(error)}`)
              ),
              Scope.extend(processes)
            ),
          { concurrency: 'unbounded', discard: true }
        );
        yield* events.publish({ _tag: 'AddonsStarted' });
        yield* events.publish({ _tag: 'AddonManifestsReady' });
      });
      const lane = yield* Effect.makeSemaphore(1);
      const whileStopped = <A, E>(effect: Effect.Effect<A, E>) =>
        lane.withPermits(1)(
          Effect.gen(function* () {
            yield* Scope.close(processes, Exit.void);
            processes = yield* Scope.make();
            return yield* effect;
          }).pipe(Effect.ensuring(startAll))
        );
      const restart = whileStopped(Effect.void);
      yield* Effect.addFinalizer(() =>
        Effect.suspend(() => Scope.close(processes, Exit.void))
      );
      yield* lane.withPermits(1)(startAll);

      const lookup = (id: string) =>
        Effect.suspend(() => {
          const connection = server.getClient(id);
          if (!connection)
            return Effect.fail(
              new AddonError({ message: `Addon ${id} is not running` })
            );
          return ready(connection).pipe(Effect.as(connection));
        });
      return Context.make(
        Addons,
        addonAdapter(() => server, database, root)
      ).pipe(
        Context.add(AddonRuntime, {
          server,
          root,
          securityCheck,
          restart,
          whileStopped,
        }),
        Context.add(AddonCalls, addonCalls(lookup)),
        Context.add(LaunchHooks, {
          run: (libraryInfo, launchType) =>
            Effect.forEach(
              server.getConnections(),
              (connection) =>
                Effect.gen(function* () {
                  yield* ready(connection);
                  const id = connection.addonInfo?.id;
                  if (!id || !connection.eventsAvailable.includes('launch-app'))
                    return;
                  const reply = yield* connection.events
                    .launchApp({ libraryInfo, launchType })
                    .pipe(
                      Effect.raceFirst(
                        addonDeadline(
                          id,
                          '5 minutes',
                          () => new Error(`${id} launch hook timed out`)
                        )
                      )
                    );
                  if (reply.statusError)
                    return yield* Effect.fail(new Error(reply.statusError));
                }),
              { concurrency: 'unbounded', discard: true }
            ).pipe(
              Effect.mapError(
                (error) =>
                  new LibraryError({
                    gameId: libraryInfo.appID,
                    message: error.message,
                  })
              )
            ),
        })
      );
    })
  );
