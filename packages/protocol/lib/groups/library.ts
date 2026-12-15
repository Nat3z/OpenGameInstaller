import { Schema } from 'effect';
import { call, group, stream } from '../define';

/**
 * A game in the library. Mirrors `LibraryInfo` from `@ogi-sdk/connect`; core
 * asserts the two stay assignable, so drift fails its typecheck.
 */
export const LibraryEntry = Schema.Struct({
  appID: Schema.Number,
  name: Schema.String,
  version: Schema.String,
  cwd: Schema.String,
  launchExecutable: Schema.String,
  launchArguments: Schema.optional(Schema.String),
  launchEnv: Schema.optional(
    Schema.Record({ key: Schema.String, value: Schema.String })
  ),
  capsuleImage: Schema.String,
  coverImage: Schema.String,
  titleImage: Schema.optional(Schema.String),
  storefront: Schema.String,
  addonsource: Schema.String,
  umu: Schema.optional(
    Schema.Struct({
      umuId: Schema.String.pipe(Schema.pattern(/^(steam|umu):\S+$/)),
      dllOverrides: Schema.optional(
        Schema.mutable(Schema.Array(Schema.String))
      ),
      protonVersion: Schema.optional(Schema.String),
      store: Schema.optional(Schema.String),
      winePrefixPath: Schema.optional(Schema.String),
      steamShortcutId: Schema.optional(Schema.Number),
      steamShortcutReaddId: Schema.optional(Schema.Number),
      steamShortcutLegacyExecutable: Schema.optional(Schema.String),
      steamShortcutLegacyName: Schema.optional(Schema.String),
    })
  ),
  redistributables: Schema.optional(
    Schema.mutable(
      Schema.Array(Schema.Struct({ name: Schema.String, path: Schema.String }))
    )
  ),
});
export type LibraryEntry = typeof LibraryEntry.Type;

export const AppID = Schema.Struct({ appID: Schema.Number });

/** One change to the library, pushed to `library.watch` subscribers. */
export const LibraryChange = Schema.Union(
  Schema.TaggedStruct('Saved', { entry: LibraryEntry }),
  Schema.TaggedStruct('Removed', { appID: Schema.Number }),
  /**
   * `managed`: core runs this session's addon hooks (it was started with
   * `library.launch`). Clients must not run hooks for managed sessions.
   * Optional on the wire so older backends, which never send it, still decode.
   */
  Schema.TaggedStruct('Launched', {
    appID: Schema.Number,
    managed: Schema.optionalWith(Schema.Boolean, { default: () => false }),
  }),
  Schema.TaggedStruct('Exited', {
    appID: Schema.Number,
    managed: Schema.optionalWith(Schema.Boolean, { default: () => false }),
  })
);
export type LibraryChange = typeof LibraryChange.Type;

/** A game folder whose manifest is not (or no longer) in the library. */
export const FoundGame = Schema.Struct({
  path: Schema.String,
  game: LibraryEntry,
  /** The entry's old, now missing, folder when the game was moved. */
  movedFrom: Schema.optional(Schema.String),
});
export type FoundGame = typeof FoundGame.Type;

/** Progress of a background file deletion started by `library.remove`. */
export const GameRemoval = Schema.Struct({
  id: Schema.String,
  appID: Schema.Number,
  gameName: Schema.String,
  status: Schema.Literal('running', 'completed', 'error'),
  progress: Schema.Number,
  deleted: Schema.Number,
  total: Schema.Number,
  error: Schema.optional(Schema.String),
});
export type GameRemoval = typeof GameRemoval.Type;

/** What adding a game did; `prefix-required` means its UMU prefix is missing. */
export const AddOutcome = Schema.Literal(
  'setup-success',
  'setup-redistributables-success',
  'setup-failed',
  'setup-prefix-required'
);
export type AddOutcome = typeof AddOutcome.Type;

/** The user-editable launch settings of a game. */
export const GameConfig = Schema.Struct({
  appID: Schema.Number,
  cwd: Schema.String,
  launchExecutable: Schema.String,
  launchArguments: Schema.optional(Schema.String),
  dllOverrides: Schema.optional(Schema.Array(Schema.String)),
  protonVersion: Schema.optional(Schema.String),
});
export type GameConfig = typeof GameConfig.Type;

const Cancelled = Schema.TaggedStruct('Cancelled', { message: Schema.String });

export const RemoveResult = Schema.Union(
  Schema.TaggedStruct('Removed', {
    warning: Schema.optional(Schema.String),
    /** Set when file deletion continues in the background (`removals`). */
    removalId: Schema.optional(Schema.String),
  }),
  Cancelled
);
export type RemoveResult = typeof RemoveResult.Type;

export const SteamShortcutResult = Schema.Union(
  Schema.TaggedStruct('Added', {
    steamAppId: Schema.optional(Schema.Number),
    installation: Schema.Literal('native', 'flatpak'),
    warning: Schema.optional(Schema.String),
  }),
  Cancelled
);
export type SteamShortcutResult = typeof SteamShortcutResult.Type;

/** Error tags `library.launch` fails with, so clients need not match text. */
export const LaunchErrorTags = {
  /** The user declined to launch after a pre hook failed. */
  Cancelled: 'LaunchCancelled',
  /** The game, or its pre or post hooks, is already running. */
  AlreadyRunning: 'GameAlreadyRunning',
} as const;

export const LibraryGroup = group('library', {
  /** Every game, most recently launched first. */
  list: call({ params: Schema.Void, result: Schema.Array(LibraryEntry) }),
  get: call({ params: AppID, result: Schema.NullOr(LibraryEntry) }),
  /** Games with a session running now, so a reconnecting client can catch up. */
  running: call({ params: Schema.Void, result: Schema.Array(Schema.Number) }),
  /**
   * Games whose session is not over: launching, running or in post hooks.
   * One that left it ended its session (`GameSessionEnded`).
   */
  sessions: call({ params: Schema.Void, result: Schema.Array(Schema.Number) }),
  /** Snapshot of `list`, then every change. */
  watch: stream({
    params: Schema.Void,
    snapshot: Schema.Array(LibraryEntry),
    update: LibraryChange,
  }),
  /**
   * Runs pre hooks, starts the game; post hooks run when it exits.
   * `wrapper` is a Steam launch command (`... waitforexitandrun ...`) to run
   * the game under; `env` is added to the game's environment. Fails with a
   * `LaunchErrorTags` tag, or `LibraryError`.
   */
  launch: call({
    params: Schema.Struct({
      appID: Schema.Number,
      wrapper: Schema.optional(Schema.String),
      env: Schema.optional(
        Schema.Record({ key: Schema.String, value: Schema.String })
      ),
    }),
    result: Schema.Void,
  }),
  /** Runs only the addon hooks of one stage, for hook-only Steam launches. */
  hooks: call({
    params: Schema.Struct({
      appID: Schema.Number,
      stage: Schema.Literal('pre', 'post'),
    }),
    result: Schema.Void,
  }),
  /** Saves an installed game and prepares it to run (UMU prefix, redists). */
  add: call({ params: LibraryEntry, result: AddOutcome }),
  configure: call({ params: GameConfig, result: Schema.Void }),
  /**
   * Removes a game and deletes its files in the background. `onlyIfMissing`
   * drops just the entry, and only while its folder is still gone.
   */
  remove: call({
    params: Schema.Struct({
      appID: Schema.Number,
      onlyIfMissing: Schema.optional(Schema.Boolean),
    }),
    result: RemoveResult,
  }),
  /**
   * Background deletions: the current list, then the whole list again after
   * each progress report or `clearRemovals`.
   */
  removals: stream({
    params: Schema.Void,
    snapshot: Schema.Array(GameRemoval),
    update: Schema.Array(GameRemoval),
  }),
  /** Forgets finished removals. */
  clearRemovals: call({
    params: Schema.Struct({ ids: Schema.Array(Schema.String) }),
    result: Schema.Void,
  }),
  /** Games whose install folder is gone. */
  missing: call({ params: Schema.Void, result: Schema.Array(LibraryEntry) }),
  /**
   * Game manifests on disk that are not in the library: download locations,
   * installed games' parent folders, and `folder` when given.
   */
  scan: call({
    params: Schema.Struct({ folder: Schema.optional(Schema.String) }),
    result: Schema.Array(FoundGame),
  }),
  /** Imports games found by `scan`; other paths are refused. */
  import: call({
    params: Schema.Struct({ paths: Schema.Array(Schema.String) }),
    result: Schema.Struct({
      imported: Schema.Number,
      errors: Schema.Array(Schema.String),
    }),
  }),
  /** DLLs in the game folder, for Wine overrides. */
  dlls: call({ params: AppID, result: Schema.Array(Schema.String) }),
  installRedistributables: call({
    params: AppID,
    result: Schema.Literal('success', 'partial', 'failed', 'not-found'),
  }),
  /** Adds (or re-adds, replacing `oldSteamAppId`) a Steam shortcut. */
  addToSteam: call({
    params: Schema.Struct({
      appID: Schema.Number,
      oldSteamAppId: Schema.optional(Schema.Number),
    }),
    result: SteamShortcutResult,
  }),
  /** Moves a game to UMU, replacing its old Steam shortcut. */
  migrateToUmu: call({ params: AppID, result: Schema.Void }),
});
