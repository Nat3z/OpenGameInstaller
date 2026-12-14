import { Schema } from 'effect';
import { call, group } from '../define';

/**
 * Addon calls proxied by core, so a frontend needs one socket instead of a
 * second connection to the addon server. Payloads are the addon SDK's own
 * shapes (`SearchResult`, `StoreData`, `CatalogResponse` in `@ogi-sdk/connect`)
 * and stay `Unknown` until those types get schemas.
 */

export const ConnectedAddon = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  /**
   * The settings link it was installed from, normalized as in
   * `AddonUpdateAvailable`; absent for addons settings don't list (dev ones).
   */
  link: Schema.optional(Schema.String),
  storefronts: Schema.Array(Schema.String),
  /** Addon events it listens for, e.g. `search`, `catalog`, `launch-app`. */
  events: Schema.Array(Schema.String),
  /** Option templates for the addon's settings page (`ConfigurationFile`). */
  configTemplate: Schema.optional(
    Schema.Record({ key: Schema.String, value: Schema.Unknown })
  ),
});
export type ConnectedAddon = typeof ConnectedAddon.Type;

const Game = {
  addonId: Schema.String,
  appID: Schema.Number,
  storefront: Schema.String,
};

const AddonId = Schema.Struct({ addonId: Schema.String });

/** An addon's saved option values, keyed by option id. */
export const AddonConfig = Schema.Record({
  key: Schema.String,
  value: Schema.Union(Schema.String, Schema.Number, Schema.Boolean),
});
export type AddonConfig = typeof AddonConfig.Type;

/** A deferred addon task (setup, download request, custom task). */
export const AddonTask = Schema.Struct({
  id: Schema.String,
  addonOwner: Schema.String,
  finished: Schema.Boolean,
  progress: Schema.Number,
  logs: Schema.Array(Schema.String),
  failed: Schema.optional(Schema.String),
  resolved: Schema.Boolean,
});
export type AddonTask = typeof AddonTask.Type;

/** Links are addon links as stored in settings (git URLs or local paths). */
const Links = Schema.Struct({ links: Schema.Array(Schema.String) });

export const AddonsGroup = group('addons', {
  list: call({ params: Schema.Void, result: Schema.Array(ConnectedAddon) }),
  /** Download options one addon offers for a game. */
  search: call({
    params: Schema.Struct({
      ...Game,
      /** What the results are for; defaults to `game`. */
      for: Schema.optional(Schema.Literal('game', 'task', 'all', 'update')),
      /** The installed game, required by addons when `for` is `update`. */
      libraryInfo: Schema.optional(Schema.Unknown),
    }),
    result: Schema.Array(Schema.Unknown),
  }),
  /** Store page data, or null when the addon has none. */
  gameDetails: call({
    params: Schema.Struct(Game),
    result: Schema.NullOr(Schema.Unknown),
  }),
  catalog: call({ params: AddonId, result: Schema.Unknown }),
  /** Games in one addon's store matching `query` (`BasicLibraryInfo[]`). */
  librarySearch: call({
    params: Schema.Struct({ addonId: Schema.String, query: Schema.String }),
    result: Schema.Array(Schema.Unknown),
  }),
  checkForUpdates: call({
    params: Schema.Struct({ ...Game, currentVersion: Schema.String }),
    result: Schema.Struct({
      available: Schema.Boolean,
      version: Schema.String,
    }),
  }),
  /** Addon icon as a data URL; not cached, so reloads show a new icon. */
  icon: call({ params: AddonId, result: Schema.NullOr(Schema.String) }),
  /** Saved option values, or null before the addon was configured. */
  config: call({ params: AddonId, result: Schema.NullOr(AddonConfig) }),
  /**
   * Saves option values after the addon accepts them. Rejected values come
   * back as per-option errors and are not saved.
   */
  configure: call({
    params: Schema.Struct({ addonId: Schema.String, values: AddonConfig }),
    result: Schema.Struct({
      ok: Schema.Boolean,
      errors: Schema.Record({ key: Schema.String, value: Schema.String }),
    }),
  }),
  /**
   * Runs one of an addon's named tasks and waits for it to finish. Progress
   * shows up in `tasks` while it runs.
   */
  runTask: call({
    params: Schema.Struct({
      addonId: Schema.String,
      taskName: Schema.String,
      manifest: Schema.optional(
        Schema.Record({ key: Schema.String, value: Schema.Unknown })
      ),
      downloadPath: Schema.optional(Schema.String),
      name: Schema.optional(Schema.String),
      /** `LibraryInfo` of the game the task runs for, if any. */
      libraryInfo: Schema.optional(Schema.Unknown),
    }),
    result: Schema.Void,
  }),
  /** Whether addons must present a secret; off means security is lowered. */
  securityCheck: call({ params: Schema.Void, result: Schema.Boolean }),
  /** Every deferred task the addons are running or have finished. */
  tasks: call({ params: Schema.Void, result: Schema.Array(AddonTask) }),
  // ---- management -----------------------------------------------------------
  /** Installs addons and adds them to settings; returns the links installed. */
  install: call({ params: Links, result: Schema.Array(Schema.String) }),
  /** Pulls every installed addon; `AddonUpdated` events report each one. */
  update: call({ params: Schema.Void, result: Schema.Void }),
  /**
   * Links with an update found and not yet applied: every
   * `AddonUpdateAvailable` since the host started, minus `AddonUpdated`.
   * Events have no replay, so a client reads this on connect.
   */
  pendingUpdates: call({
    params: Schema.Void,
    result: Schema.Array(Schema.String),
  }),
  /** Reinstalls the given addons from scratch. */
  clean: call({ params: Links, result: Schema.Void }),
  /** Deletes an installed addon and removes it from settings. */
  remove: call({ params: AddonId, result: Schema.Void }),
  /** Restarts the addon server and every addon. */
  restart: call({ params: Schema.Void, result: Schema.Void }),
});
