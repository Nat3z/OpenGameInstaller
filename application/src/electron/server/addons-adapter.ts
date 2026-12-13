import type { AddonConnection } from '@ogi-sdk/addon-server';
import { Addons } from '@ogi-sdk/core';
import { Effect, Layer } from 'effect';
import { waitForAddonManifests } from '@/electron/manager/manager.addon-readiness.js';
import { getAddonServer } from '@/electron/server/addon-server.js';
import { Database } from '@/electron/services/index.js';
import { addonAdapter, readyAddon } from '@/lib/addon-adapter.js';

/** Makes sure `connection` has its settings before a call that needs them. */
export const configureConnection = (
  connection: AddonConnection
): Effect.Effect<void, never, Database> =>
  Effect.flatMap(Database, (database) =>
    readyAddon(getAddonServer(), database, connection)
  );

/**
 * Sends every running addon its config, after waiting for all manifests.
 * Headless startup runs this before serving `/client`, since there is no
 * renderer to do the handshake.
 */
export const configureAddons: Effect.Effect<void, never, Database> = Effect.gen(
  function* () {
    const database = yield* Database;
    const connections = yield* waitForAddonManifests();
    yield* Effect.forEach(
      connections,
      (connection) =>
        // `readyAddon` is bounded, so a silent addon can't hold up `/client`.
        readyAddon(getAddonServer(), database, connection),
      { concurrency: 'unbounded', discard: true }
    );
  }
);

export const AddonsFromAddonServer = Layer.effect(
  Addons,
  Effect.map(Database, (database) => addonAdapter(getAddonServer, database))
);
