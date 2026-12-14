import { Schema } from 'effect';
import { call, group, stream } from '../define';

/**
 * User settings and the app's own lifecycle flags. Mirrors `Settings` and
 * `AppState` in the desktop app's state module. Secrets (debrid keys, qBit
 * password) are included: only trusted local clients hold a token.
 */
export const Settings = Schema.Struct({
  theme: Schema.Literal('light', 'dark', 'synthwave'),
  fileDownloadLocation: Schema.String,
  torrentClient: Schema.Literal(
    'webtorrent',
    'qbittorrent',
    'real-debrid',
    'all-debrid',
    'torbox',
    'premiumize',
    'disable'
  ),
  parallelChunkCount: Schema.Number,
  bandwidthLimit: Schema.Number,
  steamCompatibilityTool: Schema.String,
  addons: Schema.Array(Schema.String),
  marketplaceSources: Schema.Array(Schema.String),
  debridApiKey: Schema.String,
  torboxApiKey: Schema.String,
  premiumizeApiKey: Schema.String,
  alldebridApiKey: Schema.String,
  qbitHost: Schema.String,
  qbitPort: Schema.String,
  qbitUsername: Schema.String,
  qbitPassword: Schema.String,
  disableSecretCheck: Schema.Boolean,
  clientSdkUrl: Schema.String,
  steamGridDbApiKey: Schema.String,
});
export type Settings = typeof Settings.Type;

export const AppState = Schema.Struct({
  installed: Schema.Boolean,
  /** OOBE was interrupted by a tool install that needs a restart. */
  oobeRestartRequired: Schema.Boolean,
  /** Version that last ran startup migrations. */
  lastVersion: Schema.NullOr(Schema.String),
});
export type AppState = typeof AppState.Type;

/** Games to re-add to Steam and update prompts the user dismissed. */
export const UpdateState = Schema.Struct({
  requiredReadds: Schema.Array(
    Schema.Struct({
      appID: Schema.Number,
      steamAppId: Schema.optional(Schema.Number),
    })
  ),
  dismissedUpdates: Schema.Array(
    Schema.Struct({ appID: Schema.Number, updateVersion: Schema.String })
  ),
});
export type UpdateState = typeof UpdateState.Type;

export const SettingsGroup = group('settings', {
  get: call({ params: Schema.Void, result: Settings }),
  /** Merges `patch` and returns the saved settings. */
  set: call({ params: Schema.partial(Settings), result: Settings }),
  /** The settings now, then the full settings after every change. */
  watch: stream({ params: Schema.Void, snapshot: Settings, update: Settings }),
  appState: call({ params: Schema.Void, result: AppState }),
  setAppState: call({ params: Schema.partial(AppState), result: AppState }),
  updateState: call({ params: Schema.Void, result: UpdateState }),
  setUpdateState: call({ params: UpdateState, result: Schema.Void }),
});
