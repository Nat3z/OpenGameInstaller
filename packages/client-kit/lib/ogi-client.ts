import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import {
  type CallDef,
  ClientFrame,
  type ClientMessage,
  type Group,
  Groups,
  type MethodDef,
  methodName,
  type Params,
  PROTOCOL_VERSION,
  ProtocolError,
  ProtocolErrorTags,
  type Result,
  ServerFrame,
  type ServerMessage,
  type Snapshot,
  type StreamDef,
  type Update,
} from '@ogi-sdk/protocol';
import {
  Deferred,
  type Duration,
  Effect,
  Exit,
  Mailbox,
  Option,
  Schema,
  Scope,
  Stream,
} from 'effect';
import { type ConnectionObserver, ConnectionState } from './status';

const logger = createLogger(LOGGER_PREFIXES.clientKit);

/** What a subscription yields: the snapshot once, then updates. */
export type WatchEvent<M extends MethodDef> =
  | { readonly _tag: 'Snapshot'; readonly value: Snapshot<M> }
  | { readonly _tag: 'Update'; readonly value: Update<M> };

export type ParamArgs<M extends MethodDef> =
  Params<M> extends void ? [] : [params: Params<M>];

/** Typed methods for one protocol group, e.g. `client.library.list()`. */
export type GroupClient<G extends Group> = {
  readonly [K in keyof G['methods']]: G['methods'][K] extends CallDef<any, any>
    ? (
        ...args: ParamArgs<G['methods'][K]>
      ) => Effect.Effect<Result<G['methods'][K]>, ProtocolError>
    : G['methods'][K] extends StreamDef<any, any, any>
      ? (
          ...args: ParamArgs<G['methods'][K]>
        ) => Stream.Stream<WatchEvent<G['methods'][K]>, ProtocolError>
      : never;
};

/** Every protocol group, typed, as one client exposes them. */
export type EffectGroups = {
  readonly [K in keyof Groups]: GroupClient<Groups[K]>;
};

/**
 * What both `EffectOGIClient` (one connection) and `reconnect` (a client
 * that survives drops) provide.
 */
export interface EffectClient extends EffectGroups {
  readonly connection: ConnectionObserver;
  /** Groups the server said it implements in `welcome`. */
  readonly serverGroups: ReadonlyArray<string>;
  /** Settles with the reason once this client is done for good. */
  readonly disconnected: Promise<string>;
}

/** Where a client connects; `client.json` holds exactly this. */
export type Credentials = {
  /** e.g. `ws://127.0.0.1:7654/client` */
  readonly url: string;
  readonly token: string;
};

export type OGIClientOptions = {
  /** e.g. `ws://127.0.0.1:7654/client` */
  readonly url: string;
  readonly token: string;
  /** Defaults to `globalThis.WebSocket` (browsers, Bun, Node 22+). */
  readonly webSocket?: new (
    url: string
  ) => WebSocket;
  /** How long to wait for `welcome`. Defaults to 10 seconds. */
  readonly handshakeTimeout?: Duration.DurationInput;
};

type Pending =
  | {
      readonly kind: 'call';
      readonly deferred: Deferred.Deferred<unknown, ProtocolError>;
    }
  | {
      readonly kind: 'stream';
      readonly mailbox: Mailbox.Mailbox<WatchEvent<any>, ProtocolError>;
    };

/**
 * Effect client for the OGI protocol. Every method on every group in
 * `@ogi-sdk/protocol` is available, typed from the schemas; calls the server
 * has not implemented fail with `ProtocolError({ tag: 'MethodNotFound' })`.
 */
export class EffectOGIClient implements EffectClient {
  readonly library: GroupClient<Groups['library']>;
  readonly downloads: GroupClient<Groups['downloads']>;
  readonly prompts: GroupClient<Groups['prompts']>;
  readonly events: GroupClient<Groups['events']>;
  readonly addons: GroupClient<Groups['addons']>;
  readonly settings: GroupClient<Groups['settings']>;
  readonly tools: GroupClient<Groups['tools']>;

  private readonly state = new ConnectionState('connected');
  readonly connection: ConnectionObserver = this.state;
  private nextId = 0;
  /** Why the socket closed; set once, then every send fails. */
  private closed: string | undefined;
  private readonly pending = new Map<number, Pending>();
  private readonly hungUp = Promise.withResolvers<string>();
  /**
   * Settles (with the reason) once the connection is gone, whoever closed
   * it. A frontend that keeps a client around reconnects from here.
   */
  readonly disconnected: Promise<string> = this.hungUp.promise;

  private constructor(
    private readonly socket: WebSocket,
    /** Groups the server said it implements in `welcome`. */
    readonly serverGroups: ReadonlyArray<string>
  ) {
    this.library = this.groupClient(Groups.library);
    this.downloads = this.groupClient(Groups.downloads);
    this.prompts = this.groupClient(Groups.prompts);
    this.events = this.groupClient(Groups.events);
    this.addons = this.groupClient(Groups.addons);
    this.settings = this.groupClient(Groups.settings);
    this.tools = this.groupClient(Groups.tools);
  }

  /** Opens the socket, does the `hello` handshake, and closes with the scope. */
  static connect(
    options: OGIClientOptions
  ): Effect.Effect<EffectOGIClient, ProtocolError, Scope.Scope> {
    // The handshake itself stays interruptible (acquisition otherwise isn't),
    // so the timeout and a caller's cancel can both reach the socket cleanup.
    return Effect.acquireRelease(
      Effect.interruptible(EffectOGIClient.open(options)),
      (client) => Effect.sync(() => client.close())
    );
  }

  private static open(
    options: OGIClientOptions
  ): Effect.Effect<EffectOGIClient, ProtocolError> {
    return Effect.async<EffectOGIClient, ProtocolError>((resume) => {
      const WebSocketImpl = options.webSocket ?? globalThis.WebSocket;
      // A malformed URL throws here; failing (not dying) lets a live client
      // retry with fresh credentials.
      let socket: WebSocket;
      try {
        socket = new WebSocketImpl(options.url);
      } catch (cause) {
        resume(
          Effect.fail(
            new ProtocolError({
              tag: ProtocolErrorTags.Disconnected,
              message: `Could not open ${options.url}: ${cause instanceof Error ? cause.message : String(cause)}`,
            })
          )
        );
        return;
      }
      let client: EffectOGIClient | undefined;

      socket.addEventListener('open', () => {
        socket.send(
          encodeClient({
            _tag: 'hello',
            token: options.token,
            protocol: PROTOCOL_VERSION,
          })
        );
      });
      socket.addEventListener('message', (event) => {
        const message = decodeServer(String(event.data));
        if (!message) return;
        if (!client) {
          if (message._tag === 'welcome') {
            client = new EffectOGIClient(socket, message.groups);
            resume(Effect.succeed(client));
          } else if (message._tag === 'error') {
            socket.close();
            resume(Effect.fail(ProtocolError.fromWire(message.error)));
          }
          return;
        }
        client.receive(message);
      });
      socket.addEventListener('close', () => {
        if (client) client.failAll('Socket closed');
        else
          resume(
            Effect.fail(
              new ProtocolError({
                tag: ProtocolErrorTags.Disconnected,
                message: 'Socket closed before handshake',
              })
            )
          );
      });
      return Effect.sync(() => socket.close());
    }).pipe(
      // A server that accepts the socket but never answers `hello`.
      Effect.timeoutFail({
        duration: options.handshakeTimeout ?? '10 seconds',
        onTimeout: () =>
          new ProtocolError({
            tag: ProtocolErrorTags.Disconnected,
            message: 'No handshake reply',
          }),
      })
    );
  }

  close(): void {
    this.failAll('Client closed');
    this.socket.close();
  }

  private groupClient<G extends Group>(group: G): GroupClient<G> {
    const methods: Record<string, unknown> = {};
    for (const [name, def] of Object.entries(group.methods)) {
      const method = methodName(group, name);
      methods[name] =
        def._tag === 'call'
          ? (params?: unknown) => this.call(method, def, params)
          : (params?: unknown) => this.watch(method, def, params);
    }
    return methods as GroupClient<G>;
  }

  private call(
    method: string,
    def: CallDef<any, any>,
    params: unknown
  ): Effect.Effect<unknown, ProtocolError> {
    return Effect.gen(this, function* () {
      const id = this.nextId++;
      const encoded = yield* encodeParams(def.params, params);
      const deferred = yield* Deferred.make<unknown, ProtocolError>();
      this.pending.set(id, { kind: 'call', deferred });
      const raw = yield* this.send({
        _tag: 'call',
        id,
        method,
        params: encoded,
      }).pipe(
        Effect.zipRight(Deferred.await(deferred)),
        Effect.ensuring(Effect.sync(() => this.pending.delete(id)))
      );
      return yield* decodePayload(def.result, raw);
    });
  }

  private watch(
    method: string,
    def: StreamDef<any, any, any>,
    params: unknown
  ): Stream.Stream<WatchEvent<any>, ProtocolError> {
    return Stream.unwrapScoped(
      Effect.gen(this, function* () {
        const id = this.nextId++;
        const mailbox = yield* Mailbox.make<WatchEvent<any>, ProtocolError>();
        this.pending.set(id, { kind: 'stream', mailbox });
        // Interrupting the consumer tells the server to stop sending.
        yield* Effect.addFinalizer(() =>
          Effect.gen(this, function* () {
            if (!this.pending.delete(id)) return;
            yield* this.send({ _tag: 'unsubscribe', id }).pipe(Effect.ignore);
          })
        );
        yield* this.send({
          _tag: 'subscribe',
          id,
          method,
          params: yield* encodeParams(def.params, params),
        });
        // An update this client can't decode (a newer host's event or enum
        // value) is skipped, not the end of the stream.
        return Mailbox.toStream(mailbox).pipe(
          Stream.mapEffect(
            (
              event
            ): Effect.Effect<Option.Option<WatchEvent<any>>, ProtocolError> => {
              const decoded = decodePayload(
                event._tag === 'Snapshot' ? def.snapshot : def.update,
                event.value
              ).pipe(
                Effect.map((value) => Option.some({ _tag: event._tag, value }))
              );
              return event._tag === 'Snapshot'
                ? decoded
                : decoded.pipe(
                    Effect.catchAll((error) =>
                      logger
                        .warn(`[ogi-client] skipped a ${method} update`, error)
                        .pipe(Effect.as(Option.none()))
                    )
                  );
            }
          ),
          Stream.filterMap((event) => event)
        );
      })
    );
  }

  private send(message: ClientMessage): Effect.Effect<void, ProtocolError> {
    // Closed sockets drop sends silently, so a late call would wait forever.
    if (this.closed !== undefined || this.socket.readyState !== 1)
      return Effect.fail(
        new ProtocolError({
          tag: ProtocolErrorTags.Disconnected,
          message: this.closed ?? 'Socket is not open',
        })
      );
    return Effect.try({
      try: () => this.socket.send(encodeClient(message)),
      catch: () =>
        new ProtocolError({
          tag: ProtocolErrorTags.Disconnected,
          message: 'Socket is not open',
        }),
    });
  }

  private receive(message: ServerMessage): void {
    if (message._tag === 'welcome') return;
    if (message.id === null) {
      logger.sync.warn('[ogi-client] server error', message);
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    if (pending.kind === 'call') {
      if (message._tag === 'result')
        Deferred.unsafeDone(pending.deferred, Effect.succeed(message.result));
      else if (message._tag === 'error')
        Deferred.unsafeDone(
          pending.deferred,
          Effect.fail(ProtocolError.fromWire(message.error))
        );
      return;
    }
    switch (message._tag) {
      case 'snapshot':
        pending.mailbox.unsafeOffer({
          _tag: 'Snapshot',
          value: message.snapshot,
        });
        return;
      case 'update':
        pending.mailbox.unsafeOffer({ _tag: 'Update', value: message.update });
        return;
      case 'end':
        this.pending.delete(message.id);
        pending.mailbox.unsafeDone(
          message.error
            ? Exit.fail(ProtocolError.fromWire(message.error))
            : Exit.void
        );
        return;
      case 'error':
        this.pending.delete(message.id);
        pending.mailbox.unsafeDone(
          Exit.fail(ProtocolError.fromWire(message.error))
        );
        return;
    }
  }

  private failAll(reason: string): void {
    this.closed ??= reason;
    this.hungUp.resolve(this.closed);
    this.state.set('closed');
    const error = new ProtocolError({
      tag: ProtocolErrorTags.Disconnected,
      message: reason,
    });
    for (const pending of this.pending.values()) {
      if (pending.kind === 'call')
        Deferred.unsafeDone(pending.deferred, Exit.fail(error));
      else pending.mailbox.unsafeDone(Exit.fail(error));
    }
    this.pending.clear();
  }
}

const encodeClient = Schema.encodeSync(ClientFrame);
const decodeServer = (text: string): ServerMessage | undefined =>
  Option.getOrUndefined(Schema.decodeOption(ServerFrame)(text));

const encodeParams = (schema: Schema.Schema.AnyNoContext, params: unknown) =>
  Schema.encode(schema)(params).pipe(
    Effect.mapError(
      (cause) =>
        new ProtocolError({
          tag: ProtocolErrorTags.InvalidParams,
          message: cause.message,
        })
    )
  );

const decodePayload = (schema: Schema.Schema.AnyNoContext, raw: unknown) =>
  Schema.decodeUnknown(schema)(raw).pipe(
    Effect.mapError(
      (cause) =>
        new ProtocolError({
          tag: ProtocolErrorTags.BadFrame,
          message: cause.message,
        })
    )
  );
