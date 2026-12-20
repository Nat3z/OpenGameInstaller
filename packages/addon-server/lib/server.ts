import type {
  AddonDownloadStatusUpdate,
  AddonNotificationMessage,
  AddonServerHostEventListeners,
  AddonServerHostEventName,
  ConfigurationFile,
} from '@ogi-sdk/connect';
import { NetworkError } from '@ogi-sdk/errors';
import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import { randomUUID } from 'crypto';
import { Effect, Fiber, Runtime } from 'effect';
import { EventEmitter } from 'events';
import http from 'http';
import { type WebSocket, WebSocketServer } from 'ws';
import { AddonConnection } from './connections/addon.connection';
import { ClientConnection } from './connections/client.connection';
import { DeferredTasksManager } from './deffered';

const logger = createLogger(LOGGER_PREFIXES.addonServer);

export type InputAnswer = Record<string, string | number | boolean>;

export type AddonConfig = {
  securityCheck: boolean;
  port: number;
  secret?: string;
  /** Refuses websocket upgrades from anything but this machine. */
  localOnly?: boolean;
  /**
   * Who answers an addon's `input-asked`. Defaults to the first SDK
   * connection; a host can route it elsewhere (core's `Prompts`).
   */
  askInput?: (
    name: string,
    description: string,
    config: ConfigurationFile,
    /** The addon asking, when the server knows it. */
    addonId?: string
  ) => Effect.Effect<InputAnswer>;
};

const isLoopback = (address: string | undefined): boolean =>
  !!address &&
  (address === '::1' ||
    address.startsWith('127.') ||
    address.startsWith('::ffff:127.'));

export type AddonServerEventListeners =
  AddonServerHostEventListeners<AddonConnection>;
export type AddonServerEventName = AddonServerHostEventName;

/** HTTP/WebSocket addon server whose lifecycle is represented by Effects. */
export class AddonServer {
  private readonly connections = new Set<AddonConnection>();
  private readonly sdkConnections = new Set<ClientConnection>();
  private readonly clients = new Map<string, AddonConnection>();
  // last config each addon accepted, replayed when it reconnects
  private readonly lastConfigs = new Map<string, ConfigurationFile>();
  // per-addon secrets accepted besides the shared one
  private readonly extraSecrets = new Set<string>();
  private readonly deferredTasksManager = new DeferredTasksManager();
  private readonly eventEmitter = new EventEmitter();
  private readonly boundaryFibers = new Set<
    Fiber.RuntimeFiber<void, unknown>
  >();
  private server = http.createServer();
  private wss: WebSocketServer | undefined;
  private upgradeListener?: (
    req: http.IncomingMessage,
    socket: import('node:stream').Duplex,
    head: Buffer
  ) => void;
  private healthListener?: (
    req: http.IncomingMessage,
    res: http.ServerResponse
  ) => void;
  private runtime?: Runtime.Runtime<never>;
  /** Upgrades for these paths go to another protocol (e.g. core's /client). */
  private readonly upgradeRoutes = new Map<
    string,
    (ws: WebSocket, request: http.IncomingMessage) => void
  >();

  public constructor(private readonly config: AddonConfig) {
    this.config.secret ??= randomUUID();
  }

  /** EventEmitter compatibility boundary. Effectful fan-out is forked explicitly. */
  public emit<T extends AddonServerEventName>(
    event: T,
    ...args: Parameters<AddonServerEventListeners[T]>
  ): this {
    this.supervise(this.emitEffect(event, ...args));
    return this;
  }

  public emitEffect<T extends AddonServerEventName>(
    event: T,
    ...args: Parameters<AddonServerEventListeners[T]>
  ): Effect.Effect<void> {
    return Effect.gen(this, function* () {
      if (event === 'notification') {
        const [notification] = args as [AddonNotificationMessage];
        yield* Effect.forEach(
          this.sdkConnections,
          (connection) =>
            connection.sendNotification(notification).pipe(Effect.ignore),
          { concurrency: 'unbounded', discard: true }
        );
      }
      if (event === 'input-asked') {
        const [name, description, config, reply, addonId] = args as [
          string,
          string,
          ConfigurationFile,
          (
            value: Record<string, string | number | boolean>
          ) => void | Promise<void>,
          string | undefined,
        ];
        const [connection] = this.sdkConnections;
        const answer: InputAnswer = this.config.askInput
          ? yield* this.config.askInput(name, description, config, addonId)
          : connection
            ? yield* connection
                .askInput(name, description, config, addonId)
                .pipe(Effect.catchAll(() => Effect.succeed({})))
            : {};
        yield* Effect.tryPromise({
          try: () => Promise.resolve(reply(answer)),
          catch: (cause) => cause,
        }).pipe(
          Effect.tapError((error) =>
            logger.error('Failed to reply to input:', error)
          ),
          Effect.ignore
        );
      }
      this.eventEmitter.emit(event, ...args);
    });
  }

  public getConnections(): Set<AddonConnection> {
    return this.connections;
  }
  public getClient(id: string): AddonConnection | undefined {
    return this.clients.get(id);
  }

  public sendDownloadStatus(
    addonID: string,
    update: AddonDownloadStatusUpdate
  ): Effect.Effect<void> {
    const connection = this.getClient(addonID);
    return connection
      ? connection.events.noResponse
          .downloadStatus(update)
          .pipe(Effect.asVoid, Effect.ignore)
      : Effect.void;
  }

  public listenerCount(event: AddonServerEventName): number {
    return this.eventEmitter.listenerCount(event);
  }
  public addClient(id: string, connection: AddonConnection): void {
    this.clients.set(id, connection);
  }
  /** Records the config an addon accepted, so a reconnect gets it back. */
  public rememberConfig(id: string, config: ConfigurationFile): void {
    this.lastConfigs.set(id, config);
  }
  public getDeferredTasksManager(): DeferredTasksManager {
    return this.deferredTasksManager;
  }

  public removeConnection(connection: AddonConnection): void {
    this.connections.delete(connection);
    if (connection.addonInfo) this.clients.delete(connection.addonInfo.id);
  }

  public on<T extends AddonServerEventName>(
    event: T,
    listener: AddonServerEventListeners[T]
  ): this {
    this.eventEmitter.on(event, listener);
    return this;
  }

  /**
   * Hands WebSocket upgrades on `path` to `handler` instead of the addon
   * protocol, so other protocols can share this port. Routed paths only
   * accept this machine, whatever `localOnly` says for addons.
   */
  public routeUpgrade(
    path: string,
    handler: (ws: WebSocket, request: http.IncomingMessage) => void
  ): this {
    this.upgradeRoutes.set(path, handler);
    return this;
  }

  public extend(server: http.Server): this {
    this.server = server;
    return this;
  }

  public getSecret(): string {
    return this.config.secret ?? '';
  }

  /** Accepts another secret, e.g. one per addon so a host can tell connections apart. */
  public allowSecret(secret: string): void {
    this.extraSecrets.add(secret);
  }

  /** Turns the secret check on or off for connections from now on. */
  public setSecurityCheck(enabled: boolean): void {
    this.config.securityCheck = enabled;
  }

  public acceptsSecret(secret: string | undefined): boolean {
    return (
      !!secret &&
      (secret === this.config.secret || this.extraSecrets.has(secret))
    );
  }

  public stop(): Effect.Effect<void, NetworkError> {
    return Effect.gen(this, function* () {
      this.detachListeners();
      for (const connection of this.connections) connection.ws.close();
      for (const connection of this.sdkConnections)
        yield* connection.close().pipe(Effect.ignore);
      yield* this.deferredTasksManager.shutdown();
      yield* Effect.forEach(this.boundaryFibers, Fiber.interrupt, {
        discard: true,
      });
      this.boundaryFibers.clear();

      if (this.wss) {
        const wss = this.wss;
        // Routed sockets (e.g. /client) aren't in `connections`; close them too.
        for (const ws of wss.clients) ws.close();
        yield* Effect.async<void, NetworkError>((resume) => {
          wss.close((error) =>
            resume(
              error
                ? Effect.fail(
                    new NetworkError({
                      message: `Unable to stop websocket server: ${error.message}`,
                    })
                  )
                : Effect.void
            )
          );
        });
      }
      this.wss = undefined;

      if (this.server.listening) {
        // Bun still counts upgraded sockets as open after they're gone, so
        // `close` alone never calls back and the host can't exit.
        this.server.closeAllConnections();
        yield* Effect.async<void, NetworkError>((resume) => {
          this.server.close((error) =>
            resume(
              error
                ? Effect.fail(
                    new NetworkError({
                      message: `Unable to stop HTTP server: ${error.message}`,
                    })
                  )
                : Effect.void
            )
          );
        });
      }
      this.connections.clear();
      this.sdkConnections.clear();
      this.clients.clear();
    });
  }

  private handleWebSocketConnection(
    ws: WebSocket,
    request: http.IncomingMessage
  ): Effect.Effect<void> {
    return Effect.gen(this, function* () {
      if (request.url?.startsWith('/sdk')) {
        const connection = yield* ClientConnection.make(ws, this);
        this.sdkConnections.add(connection);
        ws.on('close', () => this.sdkConnections.delete(connection));
        return;
      }
      const connection = yield* AddonConnection.make(ws, this.config, this);
      this.connections.add(connection);
      ws.on('close', () => {
        const addonID = connection.addonInfo?.id;
        this.removeConnection(connection);
        this.eventEmitter.emit(
          'disconnect',
          `${connection.addonInfo?.name ?? 'Addon'} websocket closed`
        );
        if (addonID) this.eventEmitter.emit('addon-disconnect', addonID);
      });
      const success = yield* connection.setupWebsocket();
      if (!success) {
        this.removeConnection(connection);
        this.eventEmitter.emit('disconnect', 'Failed to setup websocket');
      } else {
        this.eventEmitter.emit('connect', connection);
        // a reconnecting addon (crash, dev reload) would otherwise wait until
        // the frontend configures again, and its connect event never fires
        const id: string | undefined = connection.addonInfo?.id;
        const config = id ? this.lastConfigs.get(id) : undefined;
        if (config)
          yield* connection.configure(config).pipe(
            Effect.tapError((error) =>
              logger.error(`Failed to replay config for ${id}:`, error)
            ),
            Effect.ignore
          );
      }
    }).pipe(
      Effect.catchAll((error) =>
        Effect.sync(() => {
          ws.close(1011, error.message);
          this.eventEmitter.emit('disconnect', error.message);
        })
      )
    );
  }

  private healthHandler(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): void {
    const pathname = req.url?.split('?')[0]?.replace(/\/+$/, '') ?? '';
    if (pathname === '/health') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ status: 'ok' }));
    }
  }

  public start(): Effect.Effect<void, NetworkError> {
    return Effect.gen(this, function* () {
      this.runtime = yield* Effect.runtime<never>();
      this.detachListeners();
      this.wss?.close();
      this.wss = new WebSocketServer({ noServer: true });
      this.upgradeListener = (req, socket, head) => {
        if (this.config.localOnly && !isLoopback(req.socket.remoteAddress))
          return void socket.destroy();
        const route = this.upgradeRoutes.get(req.url?.split('?')[0] ?? '');
        if (route && !isLoopback(req.socket.remoteAddress))
          return void socket.destroy();
        this.wss!.handleUpgrade(req, socket, head, (ws) => {
          if (route) route(ws, req);
          else this.supervise(this.handleWebSocketConnection(ws, req));
        });
      };
      this.server.on('upgrade', this.upgradeListener);
      this.healthListener = this.healthHandler.bind(this);
      this.server.on('request', this.healthListener);

      yield* Effect.async<void, NetworkError>((resume) => {
        const onError = (cause: Error): void => {
          this.server.off('error', onError);
          resume(
            Effect.fail(
              new NetworkError({
                message: `Unable to start addon server: ${cause.message}`,
              })
            )
          );
        };
        this.server.once('error', onError);
        this.server.listen(this.config.port, () => {
          this.server.off('error', onError);
          this.eventEmitter.emit('start');
          resume(Effect.void);
        });
      });
    });
  }

  /** Supervises Effects launched by EventEmitter and websocket callbacks. */
  private supervise<E>(effect: Effect.Effect<void, E>): void {
    const observedEffect = logger.observe(effect);
    const fiber = this.runtime
      ? Runtime.runFork(this.runtime)(observedEffect)
      : Effect.runFork(observedEffect);
    this.boundaryFibers.add(fiber);
    fiber.addObserver(() => this.boundaryFibers.delete(fiber));
  }

  private detachListeners(): void {
    if (this.upgradeListener)
      this.server.removeListener('upgrade', this.upgradeListener);
    if (this.healthListener)
      this.server.removeListener('request', this.healthListener);
    this.upgradeListener = undefined;
    this.healthListener = undefined;
  }
}
