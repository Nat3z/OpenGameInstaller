import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import { Groups, ProtocolError, ProtocolErrorTags } from '@ogi-sdk/protocol';
import {
  Deferred,
  type Duration,
  Effect,
  Schedule,
  Scope,
  Stream,
} from 'effect';
import {
  type Credentials,
  type EffectClient,
  type EffectGroups,
  EffectOGIClient,
  type OGIClientOptions,
} from './ogi-client';
import { ConnectionState } from './status';

const logger = createLogger(LOGGER_PREFIXES.clientKit);

export type ReconnectOptions = Omit<OGIClientOptions, 'url' | 'token'> & {
  /**
   * Read before every attempt: the app writes a fresh token to `client.json`
   * each time it starts, so a cached one goes stale on restart.
   */
  readonly credentials: Effect.Effect<Credentials, unknown>;
  /** Wait between attempts. Defaults to 1 second. */
  readonly retryDelay?: Duration.DurationInput;
  /**
   * Longest a call waits for a connection before failing with
   * `Disconnected`. Defaults to 15 seconds.
   */
  readonly connectTimeout?: Duration.DurationInput;
};

type AnyMethod = (...args: unknown[]) => unknown;

/**
 * A client that keeps itself connected until its scope closes.
 *
 * - Calls wait for a connection (up to `connectTimeout`), then go out once.
 *   A call in flight when the socket drops fails with `Disconnected`; it is
 *   never re-sent, since the server may already have acted on it.
 * - Streams resubscribe on the next connection and start over with a fresh
 *   `Snapshot`. Any other failure (the server ending the stream with an
 *   error, a bad snapshot frame) reaches the consumer.
 */
export const reconnect = (
  options: ReconnectOptions
): Effect.Effect<EffectClient, never, Scope.Scope> =>
  Effect.gen(function* () {
    /** The live connection, or the one being made. */
    let slot = yield* Deferred.make<EffectOGIClient, ProtocolError>();
    let current: EffectOGIClient | undefined;
    let lastWarning: string | undefined;
    /** Set once the scope closes; every wait fails from then on. */
    let done: string | undefined;
    const connection = new ConnectionState('connecting');
    const ended = Promise.withResolvers<string>();

    const disconnected = (message: string) =>
      new ProtocolError({ tag: ProtocolErrorTags.Disconnected, message });
    const next: Effect.Effect<EffectOGIClient, ProtocolError> = Effect.suspend(
      () =>
        done === undefined
          ? Deferred.await(slot)
          : Effect.fail(disconnected(done))
    );
    // Streams wait as long as it takes; a call's caller is waiting on it.
    const nextForCall = next.pipe(
      Effect.timeoutFail({
        duration: options.connectTimeout ?? '15 seconds',
        onTimeout: () =>
          disconnected(lastWarning ?? 'No connection to the server'),
      })
    );

    const session = Effect.scoped(
      Effect.gen(function* () {
        const credentials = yield* options.credentials.pipe(
          Effect.mapError((cause) => disconnected(`No credentials: ${cause}`))
        );
        const client = yield* EffectOGIClient.connect({
          ...options,
          ...credentials,
        });
        const replacement = yield* Deferred.make<
          EffectOGIClient,
          ProtocolError
        >();
        // Swapped in the tick the drop settles (before any stream that saw
        // the drop awaits it), so nothing resubscribes on the dead socket.
        void client.disconnected.then(() => {
          if (done !== undefined) return;
          slot = replacement;
          current = undefined;
          connection.set('reconnecting');
        });
        current = client;
        lastWarning = undefined;
        connection.set('connected');
        yield* Deferred.succeed(slot, client);
        const reason = yield* Effect.promise(() => client.disconnected);
        return yield* Effect.fail(disconnected(reason));
      })
    ).pipe(
      // A thrown bug (a bad frame, say) retries like a drop instead of
      // ending the client for good.
      Effect.catchAllDefect((defect) =>
        Effect.fail(disconnected(`Connection failed: ${String(defect)}`))
      ),
      Effect.tapError(({ message }) => {
        if (message === lastWarning) return Effect.void;
        lastWarning = message;
        return logger.warn('[ogi-client] reconnecting:', message);
      })
    );

    yield* session.pipe(
      Effect.retry(Schedule.spaced(options.retryDelay ?? '1 second')),
      Effect.ensuring(
        Effect.suspend(() => {
          done ??= 'Client closed';
          current = undefined;
          connection.set('closed');
          ended.resolve(done);
          return Deferred.fail(slot, disconnected(done));
        })
      ),
      Effect.forkScoped
    );

    const resubscribing = <A>(
      open: (client: EffectOGIClient) => Stream.Stream<A, ProtocolError>
    ): Stream.Stream<A, ProtocolError> =>
      Stream.unwrap(
        Effect.map(next, (client) =>
          open(client).pipe(
            Stream.catchAll((error) =>
              error.tag === ProtocolErrorTags.Disconnected
                ? Stream.unwrap(
                    Effect.promise(() => client.disconnected).pipe(
                      Effect.as(resubscribing(open))
                    )
                  )
                : Stream.fail(error)
            )
          )
        )
      );

    const groups: Record<string, Record<string, AnyMethod>> = {};
    for (const [key, group] of Object.entries(Groups)) {
      const methods: Record<string, AnyMethod> = {};
      for (const [name, def] of Object.entries(group.methods)) {
        const on = (client: EffectOGIClient): AnyMethod =>
          (client[key as keyof EffectGroups] as Record<string, AnyMethod>)[
            name
          ]!;
        methods[name] =
          def._tag === 'call'
            ? (...args) =>
                Effect.flatMap(
                  nextForCall,
                  (client) =>
                    on(client)(...args) as Effect.Effect<unknown, ProtocolError>
                )
            : (...args) =>
                resubscribing(
                  (client) =>
                    on(client)(...args) as Stream.Stream<unknown, ProtocolError>
                );
      }
      groups[key] = methods;
    }

    return {
      ...(groups as unknown as EffectGroups),
      get serverGroups(): ReadonlyArray<string> {
        return current?.serverGroups ?? [];
      },
      connection,
      disconnected: ended.promise,
    };
  });
