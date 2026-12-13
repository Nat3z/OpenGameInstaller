import { resolve } from 'node:path';
import type { LibraryInfo } from '@ogi-sdk/connect';
import {
  GameRunner,
  LaunchHooks,
  LaunchLive,
  Library,
  LibraryLive,
  LibraryStore,
} from '@ogi-sdk/core';
import { DatabaseError, LibraryError } from '@ogi-sdk/errors';
import { Effect, Layer } from 'effect';
import {
  parseLaunchArgumentTokens,
  resolveLaunchCommandTokens,
} from '../lib/launch-command';

// The portable host indexes trusted game manifests without touching the
// desktop database. Reorder only this session's index when a game starts.
const manifestStore = (games: readonly LibraryInfo[]) => {
  const entries = new Map(games.map((game) => [game.appID, game]));
  const readOnly = (operation: string) =>
    Effect.fail(
      new DatabaseError({ operation, message: 'Manifest library is read-only' })
    );
  return Layer.succeed(LibraryStore, {
    list: Effect.sync(() => [...entries.values()].reverse()),
    get: (id) => Effect.sync(() => entries.get(id) ?? null),
    markLaunched: (id) =>
      Effect.sync(() => {
        const game = entries.get(id);
        if (!game) return;
        entries.delete(id);
        entries.set(id, game);
      }),
    save: () => readOnly('library.save'),
    stageRemoval: () => readOnly('library.stageRemoval'),
  });
};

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

export const nativeLibrary = (games: readonly LibraryInfo[]) =>
  LaunchLive.pipe(
    Layer.provide(nativeRunner),
    Layer.provide(Layer.succeed(LaunchHooks, { run: () => Effect.void })),
    Layer.provideMerge(LibraryLive.pipe(Layer.provide(manifestStore(games))))
  );
