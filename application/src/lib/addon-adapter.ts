import type { AddonConnection, AddonServer } from '@ogi-sdk/addon-server';
import type {
  ConfigurationFile,
  SearchResult,
  SetupEventResponse,
} from '@ogi-sdk/connect';
import type { AddonCallsShape, AddonsShape } from '@ogi-sdk/core';
import { AddonError, formatError } from '@ogi-sdk/errors';
import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import { type Context, Effect } from 'effect';
import { buildDefaultConfig } from './addon-config.js';
import { addonDeadline, REPLY_TIMEOUT } from './addon-prompts.js';
import type { Database } from './database-service.js';
import type { AddonConfigValues } from './state.js';

const logger = createLogger(LOGGER_PREFIXES.core);

/**
 * An addon announces its events only after its first `config-update`. The
 * renderer used to send that; without one (headless, or before the window
 * loads) core sends the saved config, seeding defaults like the renderer does.
 */
// Per connection, not per addon id: a reconnected addon is a new connection
// and needs its settings again even if a replay to it failed.
const configured = new WeakSet<AddonConnection>();

const configureOne = (
  server: AddonServer,
  database: Context.Tag.Service<Database>,
  connection: AddonConnection,
  overrides?: AddonConfigValues
) =>
  Effect.gen(function* () {
    const id = connection.addonInfo?.id;
    const template = connection.configTemplate;
    if (!id || !template || configured.has(connection)) return;
    // The server's reconnect replay already got an answer: nothing to send.
    if (connection.eventsAvailable.length > 0) {
      configured.add(connection);
      return;
    }
    const saved = yield* database.addonConfig.get(id);
    const config = { ...buildDefaultConfig(template), ...saved, ...overrides };
    // Bounded: an addon that never answers is skipped (and retried on the
    // next request), not waited on by every call to the others.
    const reply = yield* connection.events
      .configUpdate(config as unknown as ConfigurationFile)
      .pipe(
        Effect.timeoutFail({
          duration: '10 seconds',
          onTimeout: () => new Error(`${id} did not answer its config`),
        })
      );
    // Addons reject settings as `success: false`; never replay those.
    const accepted =
      !reply.statusError &&
      (reply.args as { success?: boolean } | undefined)?.success !== false;
    if (accepted) {
      if (!saved || overrides) yield* database.addonConfig.set(id, config);
      configured.add(connection);
      server.rememberConfig(id, config as unknown as ConfigurationFile);
    } else yield* logger.warn(`[addons] ${id} rejected its settings`);
  });

const describe = (connection: AddonConnection) => {
  const info = connection.addonInfo;
  return info
    ? {
        id: info.id,
        name: info.name,
        version: info.version,
        description: info.description,
        storefronts: info.storefronts ?? [],
        events: connection.eventsAvailable.map(String),
        configTemplate: connection.configTemplate,
      }
    : null;
};

/** Configures one connection, bounded; a failure is logged, not raised. */
export const readyAddon = (
  server: AddonServer,
  database: Context.Tag.Service<Database>,
  connection: AddonConnection,
  overrides?: AddonConfigValues
) =>
  configureOne(server, database, connection, overrides).pipe(
    // A rejected config may include its original credentials in the error.
    Effect.catchAll(() =>
      logger.warn(`[addons] Could not configure ${connection.addonInfo?.id}`)
    )
  );

/** The desktop can replace its addon server while the adapter stays live. */
export const addonAdapter = (
  getAddonServer: () => AddonServer,
  database: Context.Tag.Service<Database>
): AddonsShape => ({
  // Connected addons as they are now; listing never waits on a config.
  // Each one is made ready in the background for the next request.
  list: Effect.suspend(() => {
    const connections = Array.from(getAddonServer().getConnections());
    return Effect.forkDaemon(
      Effect.forEach(
        connections,
        (c) => readyAddon(getAddonServer(), database, c),
        {
          concurrency: 'unbounded',
          discard: true,
        }
      )
    ).pipe(
      Effect.as(
        connections.flatMap((connection) => {
          const addon = describe(connection);
          return addon ? [addon] : [];
        })
      )
    );
  }),
  // The one addon a call needs, configured first (bounded).
  describe: (addonId) =>
    Effect.suspend(() => {
      const connection = getAddonServer().getClient(addonId);
      if (!connection) return Effect.succeed(null);
      // Read after `ready`: configuring is what announces the events.
      return readyAddon(getAddonServer(), database, connection).pipe(
        Effect.map(() => describe(connection))
      );
    }),
  call: (addonId, event, args) =>
    Effect.gen(function* () {
      const connection = getAddonServer().getClient(addonId);
      if (!connection) {
        return yield* Effect.fail(
          new AddonError({ message: `Addon ${addonId} is not running` })
        );
      }
      yield* readyAddon(getAddonServer(), database, connection);
      const send =
        event === 'search'
          ? connection.events.search(args as never)
          : event === 'game-details'
            ? connection.events.gameDetails(args as never)
            : connection.events.catalog();
      const reply = yield* send.pipe(
        Effect.mapError(
          (cause) =>
            new AddonError({
              message: `${event} failed: ${cause.message}`,
              addonName: connection.addonInfo?.name,
            })
        ),
        // An addon that stops answering (socket still open) must not hang
        // the call, or the client waiting on it, forever.
        Effect.raceFirst(
          addonDeadline(
            addonId,
            REPLY_TIMEOUT[event],
            () =>
              new AddonError({
                message: `${connection.addonInfo?.name ?? addonId} did not answer ${event}`,
                addonName: connection.addonInfo?.name,
              })
          )
        )
      );
      if (reply.statusError) {
        return yield* Effect.fail(
          new AddonError({
            message: reply.statusError,
            addonName: connection.addonInfo?.name,
          })
        );
      }
      return reply.args;
    }),
});

export const addonCalls = (
  addon: (id: string) => Effect.Effect<AddonConnection, AddonError>
): AddonCallsShape => ({
  requestDownload: (addonId, appID, result) =>
    addon(addonId).pipe(
      Effect.flatMap((connection) =>
        connection.deferred('request-dl', [
          appID,
          JSON.parse(JSON.stringify(result)) as SearchResult,
        ])
      ),
      Effect.mapError(
        (cause) =>
          new AddonError({
            message: `The addon could not find the download: ${formatError(cause)}`,
            addonName: addonId,
          })
      ),
      Effect.raceFirst(
        addonDeadline(
          addonId,
          '5 minutes',
          () =>
            new AddonError({
              message: 'Addon did not resolve the download',
              addonName: addonId,
            })
        )
      ),
      Effect.flatMap((reply) =>
        reply
          ? Effect.succeed(reply as SearchResult)
          : Effect.fail(
              new AddonError({
                message: 'The addon returned no download',
                addonName: addonId,
              })
            )
      )
    ),
  setup: (addonId, data, onProgress) =>
    addon(addonId).pipe(
      Effect.flatMap((connection) =>
        connection.deferred('setup', [data], onProgress)
      ),
      Effect.raceFirst(
        addonDeadline(
          addonId,
          '30 minutes',
          () =>
            new AddonError({
              message: 'Addon did not finish setup',
              addonName: addonId,
            })
        )
      ),
      Effect.map((reply) => reply as SetupEventResponse),
      Effect.mapError(
        (cause) =>
          new AddonError({
            message:
              formatError(cause) || 'The addon crashed while setting up.',
            addonName: addonId,
          })
      )
    ),
});
