import { Rpc, RpcGroup, type RpcMessage } from '@effect/rpc';
import type * as RpcClientError from '@effect/rpc/RpcClientError';
import type { AxiosRequestConfig } from 'axios';
import { Schema } from 'effect';
import type * as Effect from 'effect/Effect';
import type { OpenDialogOptions, SaveDialogOptions } from 'electron';

export const ELECTRON_RPC_CHANNEL = 'effect-rpc';

export interface ElectronRpcRequest {
  readonly sessionId: string;
  readonly message: RpcMessage.FromClientEncoded;
}

export interface ElectronRpcTransport {
  readonly invoke: (
    message: RpcMessage.FromClientEncoded
  ) => Promise<RpcMessage.FromServerEncoded | undefined>;
}

export const OperatingSystem = Schema.Literal('darwin', 'linux', 'win32');

export type OperatingSystem = typeof OperatingSystem.Type;

export const ReleaseUpdateChannel = Schema.Literal(
  'stable',
  'unstable',
  'nightly'
);
export type ReleaseUpdateChannel = typeof ReleaseUpdateChannel.Type;
export const UpdateChannel = Schema.Literal(
  'stable',
  'unstable',
  'nightly',
  'bleeding-edge'
);
export type UpdateChannel = typeof UpdateChannel.Type;

export class ElectronRpcError extends Schema.TaggedError<ElectronRpcError>()(
  'ElectronRpcError',
  {
    procedure: Schema.String,
    message: Schema.String,
  }
) {}

export type ElectronAxiosMethod = <A = unknown>(
  options: AxiosRequestConfig
) => Effect.Effect<
  { data: A; status: number; success: boolean },
  ElectronRpcError | RpcClientError.RpcClientError
>;

const opaque = <A>(): Schema.Schema<A> => Schema.Unknown as Schema.Schema<A>;
const withClient =
  <Client>() =>
  <Procedure extends Rpc.Any>(procedure: Procedure) =>
    procedure as Procedure & { readonly _Client: Client };
const rpc = <
  const Tag extends string,
  const Payload extends Schema.TupleType.Elements,
  Success extends Schema.Schema.Any,
>(
  tag: Tag,
  payload: Payload,
  success: Success
) =>
  Rpc.make(tag, {
    payload: Schema.Tuple(...payload),
    success,
    error: ElectronRpcError,
  });

const Void = Schema.Void;

/** What the renderer asks the desktop shell; everything else goes to the host. */
export const ElectronRpc = {
  app: {
    close: rpc('app.close', [], Void),
    hideWindow: rpc('app.hideWindow', [], Void),
    showWindow: rpc('app.showWindow', [], Void),
    minimize: rpc('app.minimize', [], Void),
    quit: rpc('app.quit', [], Void),
    setQuitHold: rpc('app.setQuitHold', [Schema.Boolean], Void),
    getOS: rpc('app.getOS', [], OperatingSystem),
    /** The Bun host's protocol socket and token; null until it listens. */
    clientConnection: rpc(
      'app.clientConnection',
      [],
      Schema.NullOr(Schema.Struct({ url: Schema.String, token: Schema.String }))
    ),
    grantRootPassword: rpc('app.grantRootPassword', [Schema.String], Void),
    openSteamKeyboard: rpc(
      'app.openSteamKeyboard',
      [
        Schema.Struct({
          x: Schema.Number,
          y: Schema.Number,
          width: Schema.Number,
          height: Schema.Number,
        }),
      ],
      Schema.Boolean
    ),
    axios: withClient<ElectronAxiosMethod>()(
      rpc(
        'app.axios',
        [opaque<AxiosRequestConfig>()],
        opaque<{ data: unknown; status: number; success: boolean }>()
      )
    ),
    isSteamDeck: rpc('app.isSteamDeck', [], Schema.Boolean),
    isOnline: rpc('app.isOnline', [], Schema.Boolean),
    getUpdateChannel: rpc(
      'app.getUpdateChannel',
      [],
      Schema.Struct({ channel: UpdateChannel, managed: Schema.Boolean })
    ),
    setUpdateChannel: rpc('app.setUpdateChannel', [ReleaseUpdateChannel], Void),
    /** Restarts through the setup, optionally opening its channel picker. */
    relaunchSetup: rpc('app.relaunchSetup', [Schema.Boolean], Void),
    getLocalImage: rpc(
      'app.getLocalImage',
      [Schema.String],
      Schema.NullOr(Schema.String)
    ),
    addToDesktop: rpc(
      'app.addToDesktop',
      [],
      Schema.Union(
        Schema.Struct({ success: Schema.Literal(true), path: Schema.String }),
        Schema.Struct({ success: Schema.Literal(false), error: Schema.String })
      )
    ),
  },
  fs: {
    dialog: {
      showOpenDialog: rpc(
        'fs.dialog.showOpenDialog',
        [opaque<OpenDialogOptions>()],
        Schema.UndefinedOr(Schema.String)
      ),
      showSaveDialog: rpc(
        'fs.dialog.showSaveDialog',
        [opaque<SaveDialogOptions>()],
        Schema.UndefinedOr(Schema.String)
      ),
    },
    /** Read-only probe for user-entered paths (download folder, local addons). */
    pathExists: rpc('fs.pathExists', [Schema.String], Schema.Boolean),
    /** Reveals the path in the OS file manager; false when it no longer exists. */
    showItemInFolder: rpc(
      'fs.showItemInFolder',
      [Schema.String],
      Schema.Boolean
    ),
  },
  state: {
    /** Remote artwork as a data URL, fetched outside the renderer's CSP. */
    loadImage: rpc('state.loadImage', [Schema.String], Schema.String),
  },
} as const;

type RpcsIn<Value> = Value extends Rpc.Any
  ? Value
  : Value extends object
    ? RpcsIn<Value[keyof Value]>
    : never;

const rpcValues = (value: object): Rpc.Any[] =>
  Object.values(value).flatMap((entry) => {
    if (
      (typeof entry === 'object' || typeof entry === 'function') &&
      entry !== null &&
      '_tag' in entry
    ) {
      return [entry as Rpc.Any];
    }
    return typeof entry === 'object' && entry !== null ? rpcValues(entry) : [];
  });

export const ElectronRpcs = RpcGroup.make(
  ...rpcValues(ElectronRpc)
) as unknown as RpcGroup.RpcGroup<RpcsIn<typeof ElectronRpc>>;
