import { Schema } from 'effect';
import { call, group } from '../define';

/** Host tooling outside any one game: first-run installs, Proton builds. */

export const ToolsGroup = group('tools', {
  /**
   * Installs what the host needs (7-Zip, UMU, ...). Logs arrive as
   * `OobeLog` events; `restartRequired` when a tool needs an app restart.
   */
  install: call({
    params: Schema.Void,
    result: Schema.Struct({
      ok: Schema.Boolean,
      restartRequired: Schema.Boolean,
    }),
  }),
  /** Validates and saves a SteamGridDB key; false when it was rejected. */
  setSteamGridDBKey: call({
    params: Schema.Struct({ key: Schema.String }),
    result: Schema.Boolean,
  }),
  /** Compatibility tools Steam has installed (Proton, GE, ...). */
  compatibilityTools: call({
    params: Schema.Void,
    result: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        installPath: Schema.String,
      })
    ),
  }),
});
