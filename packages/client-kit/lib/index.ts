// Re-exported so frontends only need client-kit.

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
export * from './client';
export * from './lists';
export * from './ogi-client';
export * from './reconnect';
export type { ConnectionObserver, ConnectionStatus } from './status';
