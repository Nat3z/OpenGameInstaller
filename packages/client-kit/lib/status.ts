import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';

const logger = createLogger(LOGGER_PREFIXES.clientKit);

export type ConnectionStatus =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'closed';

type Listener = (status: ConnectionStatus) => void;

export interface ConnectionObserver {
  /** Emits the current status immediately, then each transition until closed. */
  readonly subscribe: (listener: Listener) => () => void;
}

export class ConnectionState implements ConnectionObserver {
  private readonly listeners = new Set<Listener>();

  constructor(private status: ConnectionStatus) {}

  readonly subscribe = (listener: Listener): (() => void) => {
    if (this.status !== 'closed') this.listeners.add(listener);
    this.notify(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  set(status: ConnectionStatus): void {
    if (this.status === status || this.status === 'closed') return;
    this.status = status;
    for (const listener of this.listeners) this.notify(listener);
    if (status === 'closed') this.listeners.clear();
  }

  private notify(listener: Listener): void {
    try {
      listener(this.status);
    } catch (cause) {
      // A view throwing must not interrupt reconnect or socket cleanup.
      logger.sync.warn('[ogi-client] connection listener failed', cause);
    }
  }
}
