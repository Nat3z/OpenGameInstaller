import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import {
  type CallDef,
  type Download,
  type GameRemoval,
  type Group,
  Groups,
  type LibraryEntry,
  type ProtocolError,
  type Result,
  type StreamDef,
} from '@ogi-sdk/protocol';
import { Cause, Effect, Exit, Fiber, Option, Scope, Stream } from 'effect';
import {
  downloadsReducer,
  latest,
  libraryReducer,
  removalsReducer,
} from './lists';
import {
  type EffectClient,
  EffectOGIClient,
  type OGIClientOptions,
  type ParamArgs,
  type WatchEvent,
} from './ogi-client';
import { type ReconnectOptions, reconnect } from './reconnect';

const logger = createLogger(LOGGER_PREFIXES.clientKit);

/** Typed methods for one group, Promise-shaped for non-Effect frontends. */
export type PromiseGroupClient<G extends Group> = {
  readonly [K in keyof G['methods']]: G['methods'][K] extends CallDef<any, any>
    ? (...args: ParamArgs<G['methods'][K]>) => Promise<Result<G['methods'][K]>>
    : G['methods'][K] extends StreamDef<any, any, any>
      ? (
          ...args: [
            ...ParamArgs<G['methods'][K]>,
            onEvent: (event: WatchEvent<G['methods'][K]>) => void,
            onError?: (error: ProtocolError) => void,
          ]
        ) => () => void
      : never;
};

type Collection<A> = {
  /** The full list on subscription, after each change and after reconnect. */
  readonly subscribe: (
    onList: (items: ReadonlyArray<A>) => void,
    onError?: (error: ProtocolError) => void
  ) => () => void;
};

type AnyMethod = (...args: unknown[]) => unknown;

/**
 * Promise client: same methods, no Effect in the caller's code. Streams take
 * `onEvent` (and optionally `onError`, for when the stream fails) and return
 * an unsubscribe function.
 *
 *   const ogi = OGIClient.live({ credentials });   // or: await connect(...)
 *   const games = await ogi.library.list();
 *   const stop = ogi.library.watch((event) => render(event));
 */
export class OGIClient {
  readonly library: PromiseGroupClient<Groups['library']> &
    Collection<LibraryEntry>;
  readonly downloads: PromiseGroupClient<Groups['downloads']> &
    Collection<Download>;
  readonly prompts: PromiseGroupClient<Groups['prompts']>;
  readonly events: PromiseGroupClient<Groups['events']>;
  readonly addons: PromiseGroupClient<Groups['addons']>;
  readonly settings: PromiseGroupClient<Groups['settings']>;
  readonly tools: PromiseGroupClient<Groups['tools']>;
  /** Background game-file deletions started by `library.remove`. */
  readonly removals: Collection<GameRemoval>;

  get connection(): EffectClient['connection'] {
    return this.effect.connection;
  }

  /** Settles with the reason once the client is done for good. */
  get disconnected(): Promise<string> {
    return this.effect.disconnected;
  }

  /** Groups the server said it implements in `welcome`. */
  get serverGroups(): ReadonlyArray<string> {
    return this.effect.serverGroups;
  }

  private constructor(
    readonly effect: EffectClient,
    private readonly scope: Scope.CloseableScope
  ) {
    const library = wrap(Groups.library, effect.library);
    const downloads = wrap(Groups.downloads, effect.downloads);
    this.library = {
      ...library,
      subscribe: (onList, onError) =>
        library.watch(latest(libraryReducer, onList), onError),
    };
    this.downloads = {
      ...downloads,
      subscribe: (onList, onError) =>
        downloads.watch(latest(downloadsReducer, onList), onError),
    };
    this.prompts = wrap(Groups.prompts, effect.prompts);
    this.events = wrap(Groups.events, effect.events);
    this.addons = wrap(Groups.addons, effect.addons);
    this.settings = wrap(Groups.settings, effect.settings);
    this.tools = wrap(Groups.tools, effect.tools);
    this.removals = {
      subscribe: (onList, onError) =>
        library.removals(latest(removalsReducer, onList), onError),
    };
  }

  /** One connection; once it drops, every call fails with `Disconnected`. */
  static async connect(options: OGIClientOptions): Promise<OGIClient> {
    const scope = Effect.runSync(Scope.make());
    const effect = await run(
      EffectOGIClient.connect(options).pipe(Scope.extend(scope))
    );
    return new OGIClient(effect, scope);
  }

  /**
   * Stays connected until `close()`: calls wait for a connection (up to
   * `connectTimeout`, then fail with `Disconnected`), watches
   * resubscribe after a drop (starting over with a fresh `Snapshot`), and a
   * call cut off mid-flight fails instead of being sent twice.
   */
  static live(options: ReconnectOptions): OGIClient {
    const scope = Effect.runSync(Scope.make());
    const effect = Effect.runSync(reconnect(options).pipe(Scope.extend(scope)));
    return new OGIClient(effect, scope);
  }

  async close(): Promise<void> {
    await Effect.runPromise(Scope.close(this.scope, Exit.void));
  }
}

function wrap<G extends Group>(
  group: G,
  client: EffectClient[keyof Groups]
): PromiseGroupClient<G> {
  const methods: Record<string, AnyMethod> = {};
  for (const [name, def] of Object.entries(group.methods)) {
    const method = (client as unknown as Record<string, AnyMethod>)[name]!;
    methods[name] =
      def._tag === 'call'
        ? (...args) =>
            run(method(...args) as Effect.Effect<unknown, ProtocolError>)
        : (...args) => {
            // Params are never functions, so the first one is `onEvent`.
            const at = args.findIndex((arg) => typeof arg === 'function');
            const onEvent = args[at] as (event: unknown) => void;
            const onError = args[at + 1] as
              | ((error: ProtocolError) => void)
              | undefined;
            const fiber = Effect.runFork(
              (
                method(...args.slice(0, at)) as Stream.Stream<
                  unknown,
                  ProtocolError
                >
              ).pipe(
                Stream.runForEach((event) =>
                  Effect.sync(() => {
                    try {
                      onEvent(event);
                    } catch (cause) {
                      // A throwing view must not end the watch for later events.
                      logger.sync.warn(
                        `[ogi-client] ${group.name}.${name} listener failed`,
                        cause
                      );
                    }
                  })
                ),
                Effect.catchAll((error) =>
                  onError
                    ? Effect.sync(() => onError(error))
                    : logger.warn(
                        `[ogi-client] ${group.name}.${name} ended`,
                        error
                      )
                )
              )
            );
            return () => {
              Effect.runFork(Fiber.interrupt(fiber));
            };
          };
  }
  return methods as unknown as PromiseGroupClient<G>;
}

/** Like `Effect.runPromise`, but rejects with the ProtocolError itself. */
const run = <A>(effect: Effect.Effect<A, ProtocolError>): Promise<A> =>
  Effect.runPromiseExit(effect).then((exit) => {
    if (Exit.isSuccess(exit)) return exit.value;
    const failure = Cause.failureOption(exit.cause);
    throw Option.isSome(failure) ? failure.value : Cause.squash(exit.cause);
  });
