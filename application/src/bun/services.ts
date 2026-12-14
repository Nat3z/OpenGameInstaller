import { AppSettings, Events, Tools } from '@ogi-sdk/core';
import type { Settings as SettingsValue } from '@ogi-sdk/protocol';
import { Effect, Layer, PubSub, Stream } from 'effect';
import { Settings } from '../lib/settings-service';
import type { Settings as SettingsRow } from '../lib/state.js';
import { writeSteamGridDbKey } from '../lib/steam-grid-db';
import { listSteamCompatibilityTools } from '../lib/steam-installation';
import { installTools } from '../lib/tools';
import { addonHost } from './addons-host';
import { games } from './games';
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

/** Host tooling: first-run installs, the SteamGridDB key, Proton builds. */
const tools = (dataDir: string) =>
  Layer.effect(
    Tools,
    Effect.gen(function* () {
      const events = yield* Events;
      const context = yield* Effect.context<Settings>();
      return {
        install: () =>
          installTools(dataDir, (line) =>
            Effect.runSync(events.publish({ _tag: 'OobeLog', line }))
          ),
        setSteamGridDBKey: ({ key }) =>
          writeSteamGridDbKey(key).pipe(
            Effect.as(true),
            Effect.catchAll(() => Effect.succeed(false)),
            Effect.provide(context)
          ),
        compatibilityTools: () =>
          Effect.sync(() =>
            process.platform === 'linux' ? listSteamCompatibilityTools() : []
          ),
      };
    })
  );

/** Protocol services beyond the pipeline, for `hostServices`. */
export const protocolServices = (dataDir: string) =>
  Layer.mergeAll(appSettings, games(dataDir), tools(dataDir), addonHost);
