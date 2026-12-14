import * as fs from 'node:fs';
import type { LibraryInfo } from '@ogi-sdk/connect';
import { formatError, PlatformError } from '@ogi-sdk/errors';
import { Effect } from 'effect';
import { getCompatDataDir } from '@/electron/handlers/helpers.app/platform.js';
import { __dirname } from '@/electron/manager/manager.paths.js';
import { ipcProcedure, procedure, router } from '@/electron/rpc/router-core.js';
import { runEffectBoundary } from '@/electron/runtime.js';
import { Library } from '@/electron/services/index.js';
import { ElectronRpc } from '@/lib/electron-rpc.js';
import * as umu from '@/lib/umu.js';

/** Desktop wrappers over `@/lib/umu`, rooted at the app's data directory. */

export const umuRunExecutable = (): string => umu.umuRunPath(__dirname);
export const installUmu = () => umu.updateUmu(__dirname);

export const installRedistributablesWithUmu = (
  appID: number,
  report?: (progress: umu.RedistributableProgress) => Effect.Effect<void>
) => umu.installRedistributables(appID, __dirname, report);

/** Migrates a legacy prefix; `success: false` carries the reason. */
export const migrateToUmu = (
  appID: number,
  oldSteamAppId?: number,
  updates?: Partial<LibraryInfo>
): Effect.Effect<
  { success: boolean; error?: string; libraryInfo?: LibraryInfo },
  never,
  Library
> =>
  Effect.suspend(() =>
    umu.migrateToUmu(appID, __dirname, {
      oldSteamAppId,
      updates,
      compatDataDir:
        oldSteamAppId === undefined
          ? undefined
          : getCompatDataDir(oldSteamAppId),
    })
  ).pipe(
    Effect.map((libraryInfo) => ({ success: true, libraryInfo })),
    Effect.catchAll((error) =>
      Effect.succeed({ success: false, error: error.message })
    ),
    Effect.catchAllDefect((defect) =>
      Effect.succeed({ success: false, error: formatError(defect) })
    )
  );

const boundary = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new PlatformError({
        message: formatError(cause),
        platform: process.platform,
      }),
  });

export function registerUmuHandlers() {
  return router(
    procedure(ElectronRpc.app.checkUmuInstalled, () =>
      runEffectBoundary(Effect.sync(() => fs.existsSync(umuRunExecutable())))
    ),
    procedure(ElectronRpc.app.installUmu, () =>
      runEffectBoundary(boundary(installUmu))
    ),
    procedure(ElectronRpc.app.launchWithUmu, (appID: number) =>
      runEffectBoundary(
        Effect.gen(function* () {
          const info = yield* (yield* Library).get(appID);
          if (!info?.umu)
            return { success: false, error: 'Game is not configured for UMU' };
          return yield* umu.launchGame(info, __dirname).pipe(
            Effect.as({ success: true }),
            Effect.catchTag('PlatformError', (error) =>
              Effect.succeed({ success: false, error: error.message })
            )
          );
        })
      )
    ),
    ipcProcedure(
      ElectronRpc.app.installRedistributablesUmu,
      (_, appID: number) =>
        runEffectBoundary(installRedistributablesWithUmu(appID))
    ),
    ipcProcedure(
      ElectronRpc.app.migrateToUmu,
      (_, appID: number, oldSteamAppId?: number) =>
        runEffectBoundary(migrateToUmu(appID, oldSteamAppId))
    )
  );
}
