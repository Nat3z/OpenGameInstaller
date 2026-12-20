import { isAbsolute } from 'node:path';
import {
  AppSettings,
  Events,
  isUnsafeDownloadLocation,
  Tools,
} from '@ogi-sdk/core';
import { ValidationError } from '@ogi-sdk/errors';
import type { Settings as SettingsValue } from '@ogi-sdk/protocol';
import { Effect, Layer, Stream } from 'effect';
import { Settings } from '../lib/settings-service';
import type { Settings as SettingsRow } from '../lib/state.js';
import { writeSteamGridDbKey } from '../lib/steam-grid-db';
import { listSteamCompatibilityTools } from '../lib/steam-installation';
import { installTools } from '../lib/tools';
import { addonHost } from './addons-host';
import { games } from './games';
import { Database } from './storage';

/**
 * The checks the wire schema can't make. Setup may rewrite anything under the
 * download location, so it must be absolute and stay narrow.
 */
export const validateSettingsPatch = (
  patch: Partial<SettingsValue>,
  dataDir: string
): Effect.Effect<void, ValidationError> => {
  const location = patch.fileDownloadLocation;
  const invalid = (message: string) =>
    Effect.fail(
      new ValidationError({ message, field: 'fileDownloadLocation' })
    );
  if (location === undefined) return Effect.void;
  if (!isAbsolute(location))
    return invalid('fileDownloadLocation must be an absolute path');
  if (isUnsafeDownloadLocation(location, dataDir))
    return invalid(
      'fileDownloadLocation cannot contain the home or OpenGameInstaller data directory'
    );
  return Effect.void;
};

/** Settings and app state, straight from the shared ogi.sqlite. */
const appSettings = (dataDir: string) =>
  Layer.effect(
    AppSettings,
    Effect.gen(function* () {
      const db = yield* Database;
      const settings = yield* Settings;
      return {
        get: () => settings.get,
        // Readonly arrays on the wire, mutable rows in storage.
        set: (patch) =>
          validateSettingsPatch(patch, dataDir).pipe(
            Effect.zipRight(settings.update(patch as Partial<SettingsRow>))
          ),
        watch: () =>
          Effect.gen(function* () {
            const updates = Stream.fromQueue(yield* settings.subscribe);
            return { snapshot: yield* settings.get, updates };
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
  Layer.mergeAll(
    appSettings(dataDir),
    games(dataDir),
    tools(dataDir),
    addonHost
  );
