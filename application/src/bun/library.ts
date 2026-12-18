import {
  Events,
  GameRunner,
  LaunchLive,
  type LaunchOptions,
  Library,
  Prompts,
} from '@ogi-sdk/core';
import { LibraryError } from '@ogi-sdk/errors';
import { Effect, Layer } from 'effect';
import { Settings } from '../lib/settings-service';
import { launchGame, restoreRunningGames } from '../lib/umu';
import { ensureUmuGame } from './games';

/** Starts games directly, or through UMU (kept under `dataDir`) on Linux. */
const nativeRunner = (dataDir: string) =>
  Layer.effect(
    GameRunner,
    Effect.gen(function* () {
      const context = yield* Effect.context<
        Library | Events | Settings | Prompts
      >();
      return {
        start: (appID: number, options?: LaunchOptions) =>
          Effect.gen(function* () {
            // A Steam wrapper brings its own Proton; launching an older
            // Windows game directly needs it moved onto UMU first.
            const game = options?.wrapper
              ? yield* (yield* Library).require(appID)
              : yield* ensureUmuGame(appID, dataDir);
            yield* launchGame(game, dataDir, {
              wrapper: options?.wrapper,
              env: options?.env && { ...options.env },
            });
          }).pipe(
            Effect.mapError(
              (error) =>
                new LibraryError({
                  gameId: appID,
                  message:
                    error._tag === 'GameNotFound'
                      ? 'Game unavailable'
                      : error.message,
                })
            ),
            Effect.provide(context)
          ),
      };
    })
  );

/** The launcher, picking back up games a previous host left running. */
export const nativeLaunch = (dataDir: string) =>
  Layer.scopedDiscard(restoreRunningGames(dataDir)).pipe(
    Layer.provideMerge(LaunchLive.pipe(Layer.provide(nativeRunner(dataDir))))
  );
