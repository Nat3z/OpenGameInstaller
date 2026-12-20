// Re-exported so frontends only need client-kit.

export type {
  AddonServerToClientEventArgs,
  ConnectedAddonInfo,
} from '@ogi-sdk/connect';
export {
  type AddonConfig,
  type AddonTask,
  type AppState,
  type Download,
  type FoundGame,
  type GameConfig,
  type GameRemoval,
  type LibraryEntry,
  ProtocolError,
  type Settings,
  type UpdateState,
} from '@ogi-sdk/protocol';
export type {
  AddonForwardResponseMessage,
  AddonProxyMetadata,
  EffectAddonProxy,
} from './_generated/addon-proxy';
export * from './client';
export * from './connection';
export * from './lists';
export * from './ogi-client';
export * from './promise';
export * from './reconnect';
export type { ConnectionObserver, ConnectionStatus } from './status';
export * from './types';
