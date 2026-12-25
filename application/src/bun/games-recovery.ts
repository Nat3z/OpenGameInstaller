import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Launcher, LaunchHooks, Library } from '@ogi-sdk/core';
import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import { Deferred, Effect, Exit, Layer } from 'effect';
import { AddonRuntime } from './addons';

const logger = createLogger(LOGGER_PREFIXES.core);

/** A finished game's PID file becomes a marker until its post hooks settle. */
const owedHooks = (dataDir: string) => {
  const folder = join(dataDir, 'logs', 'games');
  const file = (appID: number): string => join(folder, `${appID}.hooks`);
  const attempt = (change: () => void): Effect.Effect<void> =>
    Effect.try(change).pipe(
      Effect.catchAll((error) =>
        logger.warn('[launch] Could not record owed post hooks', error)
      )
    );
  const add = (appID: number) =>
    attempt(() => {
      mkdirSync(folder, { recursive: true });
      writeFileSync(file(appID), '');
    });
  return {
    add,
    remove: (appID: number) =>
      attempt(() => rmSync(file(appID), { force: true })),
    list: Effect.try(() =>
      readdirSync(folder)
        .filter((name) => /^\d+\.hooks$/.test(name))
        .map((name) => Number.parseInt(name, 10))
    ).pipe(Effect.orElseSucceed((): number[] => [])),
  };
};

/**
 * The addons' `LaunchHooks`, with post hooks that survive a dying addon or
 * host. Steam's Stop signals the addons along with the game, so an addon can
 * die just before or during its hook: the stage then runs once more, which
 * restarts it first. Hooks cut off by the host stopping stay owed.
 */
export const durableHooks = (dataDir: string) =>
  Layer.effect(
    LaunchHooks,
    Effect.gen(function* () {
      const hooks = yield* LaunchHooks;
      const { server } = yield* AddonRuntime;
      const owed = owedHooks(dataDir);
      const connected = (): string[] =>
        [...server.getConnections()].flatMap(
          ({ addonInfo, eventsAvailable }) =>
            addonInfo?.id && eventsAvailable.includes('launch-app')
              ? [addonInfo.id]
              : []
        );
      const hooked = new Map<number, string[]>();

      return {
        run: (game, stage) => {
          const run = hooks.run(game, stage);
          if (stage === 'pre')
            return Effect.ensuring(
              run,
              Effect.sync(() => {
                hooked.set(game.appID, connected());
              })
            );
          return Effect.gen(function* () {
            yield* owed.add(game.appID);
            const expected = new Set([
              ...(hooked.get(game.appID) ?? []),
              ...connected(),
            ]);
            hooked.delete(game.appID);
            let result = yield* Effect.exit(run);
            if ([...expected].some((id) => !server.getClient(id))) {
              yield* logger.warn(
                `[launch] An addon died around the post hooks of ${game.appID}; running them again`
              );
              // Its socket can close a moment before its process is reaped,
              // and only a reaped one is restarted.
              yield* Effect.sleep('500 millis');
              result = yield* Effect.exit(run);
            }
            // Settled, even if a hook reported an error.
            yield* owed.remove(game.appID);
            if (Exit.isFailure(result))
              return yield* Effect.failCause(result.cause);
          });
        },
      };
    })
  );

/**
 * On start, runs the post hooks a previous host never finished: the game
 * exited while no host ran, or the host died during them. Build it after the
 * games still running are restored; those run their hooks on their own exit.
 */
export const recoverPostHooks = (dataDir: string) =>
  Layer.scoped(
    Launcher,
    Effect.gen(function* () {
      const launcher = yield* Launcher;
      const library = yield* Library;
      const owed = owedHooks(dataDir);
      const recovering = new Map<number, Deferred.Deferred<void>>();

      for (const appID of yield* owed.list) {
        // Reserved rather than claimed: a session's events would close the
        // window of a Steam shortcut that is about to launch this game.
        const token = yield* library.reserve(appID);
        if (token === null) continue;
        const done = yield* Deferred.make<void>();
        recovering.set(appID, done);
        yield* logger.info(`[launch] Running the post hooks ${appID} missed`);
        yield* Effect.forkScoped(
          library.require(appID).pipe(
            Effect.zipRight(launcher.hooks(appID, 'post')),
            Effect.catchTag('GameNotFound', () => owed.remove(appID)),
            Effect.catchAll((error) =>
              logger.warn(`[launch] post hooks failed for ${appID}`, error)
            ),
            Effect.ensuring(library.unreserve(appID, token)),
            Effect.ensuring(
              Effect.suspend(() => {
                recovering.delete(appID);
                return Deferred.succeed(done, undefined);
              })
            )
          )
        );
      }

      // Waits rather than failing as already running: the launch that started
      // this host (a Steam shortcut) may be for this very game, and its pre
      // hooks (a save restore) must not come first.
      const recovered = (appID: number): Effect.Effect<void> =>
        Effect.suspend(() => {
          const done = recovering.get(appID);
          return done ? Deferred.await(done) : Effect.void;
        });
      const allRecovered = Effect.suspend(() =>
        Effect.forEach([...recovering.keys()], recovered, { discard: true })
      );
      return {
        idle: Effect.zipRight(allRecovered, launcher.idle),
        hooksIdle: Effect.zipRight(allRecovered, launcher.hooksIdle),
        hooks: (appID, stage) =>
          Effect.zipRight(recovered(appID), launcher.hooks(appID, stage)),
        launch: (appID, options) =>
          Effect.zipRight(recovered(appID), launcher.launch(appID, options)),
      };
    })
  );
