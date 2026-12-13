import { resolve } from 'node:path';
import { GameRunner, LaunchLive, Library } from '@ogi-sdk/core';
import { LibraryError } from '@ogi-sdk/errors';
import { Effect, Layer } from 'effect';
import {
  parseLaunchArgumentTokens,
  resolveLaunchCommandTokens,
} from '../lib/launch-command';

const nativeRunner = Layer.effect(
  GameRunner,
  Effect.map(Library, (library) => ({
    start: (appID: number) =>
      Effect.gen(function* () {
        const game = yield* library
          .require(appID)
          .pipe(
            Effect.mapError(
              () =>
                new LibraryError({ gameId: appID, message: 'Game unavailable' })
            )
          );
        if (game.umu)
          return yield* new LibraryError({
            gameId: appID,
            message: 'UMU games require the desktop host',
          });
        const { command, args } = resolveLaunchCommandTokens(
          resolve(game.cwd, game.launchExecutable),
          [],
          parseLaunchArgumentTokens(game.launchArguments)
        );
        const child = yield* Effect.try({
          try: () =>
            Bun.spawn([command, ...args], {
              cwd: game.cwd,
              env: { ...process.env, ...game.launchEnv },
              stdin: 'ignore',
              stdout: 'inherit',
              stderr: 'inherit',
            }),
          catch: (cause) =>
            new LibraryError({ gameId: appID, message: String(cause) }),
        });
        child.unref();
        yield* library.markLaunched(appID).pipe(Effect.ignore);
        yield* library.notifyLaunched(appID);
        void child.exited.then(() =>
          Effect.runPromise(library.notifyExited(appID))
        );
      }),
  }))
);

export const nativeLaunch = LaunchLive.pipe(Layer.provide(nativeRunner));
