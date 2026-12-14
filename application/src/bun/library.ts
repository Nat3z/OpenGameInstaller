import {
  Events,
  GameRunner,
  LaunchLive,
  type LaunchOptions,
  Library,
} from '@ogi-sdk/core';
import { LibraryError } from '@ogi-sdk/errors';
import { Effect, Layer } from 'effect';
import { launchGame } from '../lib/umu';

/** Starts games directly, or through UMU (kept under `dataDir`) on Linux. */
const nativeRunner = (dataDir: string) =>
  Layer.effect(
    GameRunner,
    Effect.gen(function* () {
      const context = yield* Effect.context<Library | Events>();
      return {
        start: (appID: number, options?: LaunchOptions) =>
          Effect.flatMap(Library, (library) => library.require(appID)).pipe(
            Effect.flatMap((game) =>
              launchGame(game, dataDir, {
                wrapper: options?.wrapper,
                env: options?.env && { ...options.env },
              })
            ),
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

export const nativeLaunch = (dataDir: string) =>
  LaunchLive.pipe(Layer.provide(nativeRunner(dataDir)));
