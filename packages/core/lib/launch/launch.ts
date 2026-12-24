import type { LibraryInfo } from '@ogi-sdk/connect';
import { LibraryError } from '@ogi-sdk/errors';
import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import { LaunchErrorTags, LibraryGroup } from '@ogi-sdk/protocol';
import {
  Context,
  Data,
  Deferred,
  Effect,
  FiberSet,
  Layer,
  Option,
  Stream,
} from 'effect';
import { Events } from '../events/events';
import { Library } from '../library/library';
import { Prompts } from '../prompts/prompts';
import { type Implementation, implement } from '../server/router';

const logger = createLogger(LOGGER_PREFIXES.core);

/**
 * Adapter: runs every addon's `launch-app` hook for a game. The desktop's
 * Bun host asks its addon server; every hook runs, and the errors of all
 * that failed come back together.
 */
export type LaunchHooksShape = {
  readonly run: (
    game: LibraryInfo,
    stage: 'pre' | 'post'
  ) => Effect.Effect<void, LibraryError>;
};

export class LaunchHooks extends Context.Tag('@ogi-sdk/core/LaunchHooks')<
  LaunchHooks,
  LaunchHooksShape
>() {}

/**
 * Adapter: starts the game process (umu, legacy spawn, Steam shortcut). It
 * reports start and exit through `Library.notifyLaunched/notifyExited`,
 * which is what triggers post-launch hooks.
 */
export type LaunchOptions = {
  /** A Steam launch command to run the game under. */
  readonly wrapper?: string;
  readonly env?: Readonly<Record<string, string>>;
};

export type GameRunnerShape = {
  readonly start: (
    appID: number,
    options?: LaunchOptions
  ) => Effect.Effect<void, LibraryError>;
};

export class GameRunner extends Context.Tag('@ogi-sdk/core/GameRunner')<
  GameRunner,
  GameRunnerShape
>() {}

export class LaunchCancelled extends Data.TaggedError(
  LaunchErrorTags.Cancelled
)<{ readonly message: string; readonly gameId: number }> {}

export class GameAlreadyRunning extends Data.TaggedError(
  LaunchErrorTags.AlreadyRunning
)<{ readonly message: string; readonly gameId: number }> {}

/**
 * The launch flow every frontend shares:
 *   pre hooks -> (on failure, ask whether to launch anyway) -> start
 *   ... game exits -> post hooks
 */
export type LauncherShape = {
  readonly launch: (
    appID: number,
    options?: LaunchOptions
  ) => Effect.Effect<
    void,
    LibraryError | LaunchCancelled | GameAlreadyRunning,
    Library | Prompts
  >;
  /** Runs one stage's hooks without launching (hook-only Steam launches). */
  readonly hooks: (
    appID: number,
    stage: 'pre' | 'post'
  ) => Effect.Effect<void, LibraryError>;
  /**
   * Waits for managed games and their post hooks when the host and games
   * are stopping together.
   */
  readonly idle: Effect.Effect<void>;
  /** Settles once no post hooks are in flight, whatever games still run. */
  readonly hooksIdle: Effect.Effect<void>;
};

export class Launcher extends Context.Tag('@ogi-sdk/core/Launcher')<
  Launcher,
  LauncherShape
>() {}

/**
 * Builds the `Launcher` and its post-hook watcher. Post hooks run only for
 * managed sessions (ones this launcher started); the desktop renderer still
 * runs hooks for launches it starts and skips managed ones.
 */
export const LaunchLive: Layer.Layer<
  Launcher,
  never,
  Library | LaunchHooks | GameRunner
> = Layer.scoped(
  Launcher,
  Effect.gen(function* () {
    const hooks = yield* LaunchHooks;
    const runner = yield* GameRunner;
    const library = yield* Library;
    const events = yield* Effect.serviceOption(Events);

    // Managed sessions still running and post hooks in flight; they end with
    // the layer, and `idle` waits on them.
    const ending = yield* FiberSet.make();
    // The post hooks among them, for `hooksIdle`.
    const hooking = yield* FiberSet.make();
    const sessions = new Map<number, Deferred.Deferred<void>>();
    const postHooks = (appID: number) =>
      library.get(appID).pipe(
        Effect.flatMap((game) =>
          game ? hooks.run(game, 'post') : Effect.void
        ),
        Effect.catchAll((error) =>
          logger.warn(`[launch] post hooks failed for ${appID}`, error)
        ),
        // The game stays owned until here, so a relaunch can't run its pre
        // hooks (a save restore) while these (a save backup) still run.
        Effect.ensuring(library.endHooks(appID)),
        Effect.ensuring(
          Option.match(events, {
            onNone: () => Effect.void,
            onSome: (events) =>
              events.publish({ _tag: 'GameSessionEnded', appID }),
          })
        )
      );

    // Lives as long as the layer. `managed` exits come only from sessions
    // that really launched, so a failed start runs no post hooks. Each exit's
    // hooks get their own fiber: one unanswered prompt holds up no other game.
    // The hooks join `ending` before the session leaves it, so `idle` never
    // settles in between.
    yield* Effect.forkScoped(
      (yield* library.changes).pipe(
        Stream.runForEach((change) =>
          Effect.gen(function* () {
            if (change._tag === 'Launched' && change.managed) {
              const exited = yield* Deferred.make<void>();
              sessions.set(change.appID, exited);
              yield* FiberSet.run(ending, Deferred.await(exited));
            } else if (change._tag === 'Exited' && change.managed) {
              yield* FiberSet.add(
                hooking,
                yield* FiberSet.run(ending, postHooks(change.appID))
              );
              const exited = sessions.get(change.appID);
              sessions.delete(change.appID);
              if (exited) yield* Deferred.succeed(exited, undefined);
            }
          })
        )
      )
    );

    // Pre hooks (asking whether to go on if they fail), then the game.
    const startClaimed = (game: LibraryInfo, options?: LaunchOptions) =>
      Effect.gen(function* () {
        const pre = yield* Effect.either(hooks.run(game, 'pre'));
        if (pre._tag === 'Left') {
          const answer = yield* Effect.flatMap(Prompts, (prompts) =>
            prompts.ask({
              _tag: 'Confirm',
              title: 'Addon pre-launch step failed',
              message: pre.left.message,
              detail: 'Launch the game anyway?',
              confirmLabel: 'Launch anyway',
              cancelLabel: 'Cancel',
            })
          );
          if (answer._tag !== 'Confirm' || !answer.confirmed) {
            return yield* new LaunchCancelled({
              message: 'Launch cancelled',
              gameId: game.appID,
            });
          }
        }

        // Once starting, finish: a client hanging up mid-start must not drop
        // the claim while the host can still spawn the game.
        yield* Effect.uninterruptible(runner.start(game.appID, options));
      });

    return {
      idle: FiberSet.awaitEmpty(ending),
      hooksIdle: FiberSet.awaitEmpty(hooking),
      hooks: (appID, stage) =>
        library.require(appID).pipe(
          Effect.mapError(
            (cause) =>
              new LibraryError({ message: cause.message, gameId: appID })
          ),
          Effect.flatMap((game) => hooks.run(game, stage))
        ),
      launch: (appID, options) =>
        Effect.gen(function* () {
          const game = yield* library.require(appID).pipe(
            Effect.mapError(
              (cause) =>
                new LibraryError({
                  message:
                    cause._tag === 'GameNotFound'
                      ? 'Game not found'
                      : cause.message,
                  gameId: appID,
                })
            )
          );

          // Claimed before the hooks so a second launch (or a running
          // desktop session) can't share, then drop, this session's hooks.
          if (!(yield* library.claimHooks(appID)))
            return yield* new GameAlreadyRunning({
              message: 'Game is already running',
              gameId: appID,
            });
          yield* startClaimed(game, options).pipe(
            // Whatever stops the launch (hooks, cancel, runner) frees the
            // claim; a game that did start keeps it (`releaseHooks` only drops
            // a claim still pending) until its own exit.
            Effect.onError(() => library.releaseHooks(appID))
          );
        }),
    };
  })
);

export const LaunchHandlers: Implementation<Launcher | Library | Prompts> =
  implement<typeof LibraryGroup, Launcher | Library | Prompts>(LibraryGroup, {
    launch: ({ appID, ...options }) =>
      Effect.flatMap(Launcher, (launcher) => launcher.launch(appID, options)),
    hooks: ({ appID, stage }) =>
      Effect.flatMap(Launcher, (launcher) => launcher.hooks(appID, stage)),
  });
