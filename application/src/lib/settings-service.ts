import type { DatabaseError } from '@ogi-sdk/errors';
import { Context, Effect, Layer, PubSub, type Queue, type Scope } from 'effect';
import { Database } from './database-service.js';
import type { Settings as SettingsRow } from './state.js';

/**
 * Typed read/write access to user settings. A thin facade over `Database`
 * that also owns derived settings used by the hosts. Every settings write
 * goes through `update`, which is what `subscribe` reports.
 */
export type SettingsShape = {
  readonly get: Effect.Effect<SettingsRow, DatabaseError>;
  readonly update: (
    patch: Partial<SettingsRow>
  ) => Effect.Effect<SettingsRow, DatabaseError>;
  /** The saved settings after every `update`, from now on. */
  readonly subscribe: Effect.Effect<
    Queue.Dequeue<SettingsRow>,
    never,
    Scope.Scope
  >;
  /** Addon links the user has configured. */
  readonly addons: Effect.Effect<string[], DatabaseError>;
  readonly setAddons: (addons: string[]) => Effect.Effect<void, DatabaseError>;
  /** Trimmed Steam compatibility tool; the stored default is `proton_experimental`. */
  readonly steamCompatibilityTool: Effect.Effect<string, DatabaseError>;
};

export class Settings extends Context.Tag('Settings')<
  Settings,
  SettingsShape
>() {}

export const SettingsLive: Layer.Layer<Settings, never, Database> =
  Layer.effect(
    Settings,
    Effect.gen(function* () {
      const database = yield* Database;
      const changes = yield* PubSub.unbounded<SettingsRow>();
      const update = (patch: Partial<SettingsRow>) =>
        database.settings
          .update(patch)
          .pipe(Effect.tap((saved) => PubSub.publish(changes, saved)));
      return {
        get: database.settings.get,
        update,
        subscribe: PubSub.subscribe(changes),
        addons: database.settings.get.pipe(
          Effect.map((settings) => settings.addons)
        ),
        setAddons: (addons) => update({ addons }).pipe(Effect.asVoid),
        steamCompatibilityTool: database.settings.get.pipe(
          Effect.map((settings) => settings.steamCompatibilityTool.trim())
        ),
      };
    })
  );
