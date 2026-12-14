import { type DatabaseError, LibraryError } from '@ogi-sdk/errors';
import { Effect } from 'effect';
import {
  addDeckGameToSteam,
  findSteamAppIdForGame,
} from '@/electron/handlers/handler.steam.js';
import {
  installRedistributablesWithUmu,
  migrateToUmu,
} from '@/electron/handlers/handler.umu.js';
import { sendIPCMessage } from '@/electron/main.js';
import { ipcProcedure, router } from '@/electron/rpc/router-core.js';
import { runEffectBoundary } from '@/electron/runtime.js';
import {
  type AppServices,
  Downloads,
  Library,
} from '@/electron/services/index.js';
import { ElectronRpc } from '@/lib/electron-rpc.js';
import { isLinux, type RedistributableProgress } from '@/lib/umu.js';

/**
 * Installs a saved game's redistributables, moving a legacy game onto UMU
 * first. Progress goes to the renderer and, with `downloadId`, the download.
 */
export const installRedistributables = (
  appID: number,
  downloadId?: string
): Effect.Effect<
  'success' | 'partial' | 'failed',
  LibraryError | DatabaseError,
  AppServices
> =>
  Effect.gen(function* () {
    const downloads = yield* Downloads;
    const report = (progress: RedistributableProgress) =>
      Effect.promise(() =>
        sendIPCMessage('app:redistributable-progress', {
          appID,
          downloadId,
          ...progress,
        })
      ).pipe(
        Effect.zipRight(
          downloadId
            ? downloads.report(downloadId, {
                // The game itself is installed unless it went missing;
                // partial failures stay `completed` but keep their reason.
                status:
                  progress.kind !== 'done'
                    ? 'installing-redistributables'
                    : progress.result === 'not-found'
                      ? 'error'
                      : 'completed',
                progress: progress.overallProgress / 100,
                speed: 0,
                // `null` clears a failure left by an earlier attempt.
                error:
                  progress.kind === 'done' && progress.result !== 'success'
                    ? (progress.error ??
                      `${progress.failedCount} redistributable(s) failed`)
                    : null,
              })
            : Effect.void
        )
      );
    const fail = (message: string) =>
      report({
        kind: 'done',
        total: 0,
        completedCount: 0,
        failedCount: 0,
        overallProgress: 100,
        result: 'failed',
        error: message,
      }).pipe(
        Effect.zipRight(
          Effect.fail(new LibraryError({ message, gameId: appID }))
        )
      );

    const appInfo = yield* (yield* Library).get(appID);
    if (isLinux() && appInfo && !appInfo.umu) {
      const steamAppId = yield* findSteamAppIdForGame(appID).pipe(
        Effect.catchAll(() => fail('Failed to inspect the Steam shortcut'))
      );
      const migration = yield* migrateToUmu(appID, steamAppId);
      if (!migration.success)
        return yield* fail(
          migration.error ?? 'Failed to migrate legacy prefix to UMU'
        );
    }

    const result = yield* installRedistributablesWithUmu(appID, report);
    if (result === 'not-found')
      return yield* Effect.fail(
        new LibraryError({ message: 'Game not found', gameId: appID })
      );
    yield* Effect.forkDaemon(addDeckGameToSteam(appID));
    // Failures are non-fatal: each already notified, and the game is installed.
    return result;
  });

export function registerRedistributableHandlers() {
  return router(
    ipcProcedure(
      ElectronRpc.app.installRedistributables,
      (_, appID: number, downloadId?: string) =>
        runEffectBoundary(
          installRedistributables(appID, downloadId).pipe(
            Effect.catchTags({
              DatabaseError: () => Effect.succeed('failed' as const),
              LibraryError: (error) =>
                Effect.succeed(
                  error.message === 'Game not found'
                    ? ('not-found' as const)
                    : ('failed' as const)
                ),
            })
          )
        )
    )
  );
}
