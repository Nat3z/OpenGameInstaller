import {
  AddonHost,
  AppSettings,
  Games,
  notImplemented,
  Tools,
} from '@ogi-sdk/core';
import type { Settings as SettingsValue } from '@ogi-sdk/protocol';
import { Effect, Layer, PubSub, Stream } from 'effect';
import type { Settings as SettingsRow } from '../lib/state.js';
import { Database } from './storage';

/** Settings and app state, straight from the shared ogi.sqlite. */
const appSettings = Layer.effect(
  AppSettings,
  Effect.gen(function* () {
    const db = yield* Database;
    const changes = yield* PubSub.unbounded<SettingsValue>();
    return {
      get: () => db.settings.get,
      // Readonly arrays on the wire, mutable rows in storage.
      set: (patch) =>
        db.settings
          .update(patch as Partial<SettingsRow>)
          .pipe(Effect.tap((saved) => PubSub.publish(changes, saved))),
      watch: () =>
        Effect.gen(function* () {
          const updates = Stream.fromQueue(yield* PubSub.subscribe(changes));
          return { snapshot: yield* db.settings.get, updates };
        }),
      appState: () => db.appState.get,
      setAppState: (patch) => db.appState.update(patch),
      updateState: () => db.updateState.get,
      setUpdateState: (state) =>
        db.updateState.set(state as Parameters<typeof db.updateState.set>[0]),
    };
  })
);

// Not ported to the Bun host yet; each method answers `NotImplemented`.
const missing = <K extends string>(group: string, methods: ReadonlyArray<K>) =>
  Object.fromEntries(
    methods.map((name) => [name, () => notImplemented(`${group}.${name}`)])
  ) as Record<K, () => ReturnType<typeof notImplemented>>;

const games = Layer.succeed(
  Games,
  missing('library', [
    'add',
    'configure',
    'remove',
    'removals',
    'clearRemovals',
    'missing',
    'scan',
    'import',
    'dlls',
    'installRedistributables',
    'addToSteam',
    'migrateToUmu',
  ])
);

const tools = Layer.succeed(
  Tools,
  missing('tools', ['install', 'setSteamGridDBKey', 'compatibilityTools'])
);

const addonHost = Layer.succeed(
  AddonHost,
  missing('addons', [
    'librarySearch',
    'checkForUpdates',
    'icon',
    'config',
    'configure',
    'tasks',
    'install',
    'update',
    'clean',
    'remove',
    'restart',
  ])
);

/** Protocol services beyond the pipeline, for `hostServices`. */
export const protocolServices = Layer.mergeAll(
  appSettings,
  games,
  tools,
  addonHost
);
