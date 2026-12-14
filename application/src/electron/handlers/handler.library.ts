import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import { ipcProcedure, router } from '@/electron/rpc/router-core.js';

/**
 * Library CRUD IPC handlers
 * Updated to support UMU (Unified Launcher for Windows Games on Linux)
 */

import type { LibraryInfo } from '@ogi-sdk/connect';
import {
  appMetadataSubtrees,
  type DeleteGuardRoots,
  filesystemRoot,
  findManifests,
  isUnsafeDownloadLocation,
  normalizeDeletePath,
  planGameFileDeletion,
  readManifest,
  relocateGame,
  removeManifest,
  systemSubtrees,
  writeManifests,
} from '@ogi-sdk/core';
import { FileSystemError, LibraryError } from '@ogi-sdk/errors';
import { spawn } from 'child_process';
import { Effect } from 'effect';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import { homedir } from 'os';
import { basename, dirname, join } from 'path';
import { parse as shellQuoteParse } from 'shell-quote';
import {
  addDeckGameToSteam,
  addUmuGameToSteam,
  findSteamAppIdForGame,
  runSteamMutationWithConfirmation,
} from '@/electron/handlers/handler.steam.js';
import { migrateToUmu } from '@/electron/handlers/handler.umu.js';
import {
  generateNotificationId,
  notifyError,
  notifyInfo,
  notifySuccess,
} from '@/electron/handlers/helpers.app/notifications.js';
import {
  getCurrentUsername,
  isLinux,
} from '@/electron/handlers/helpers.app/platform.js';
import { sessionDownloadLocations } from '@/electron/lib/download-paths.js';
import { sendIPCMessage, sendNotification } from '@/electron/main.js';
import { __dirname } from '@/electron/manager/manager.paths.js';
import {
  ipcServiceBoundary,
  runElectronEffect,
  runElectronSync,
} from '@/electron/runtime.js';
import {
  dropWindowHold,
  finishOnExit,
  holdForWindow,
  whileWrapped,
} from '@/electron/server/unmanaged-sessions.js';
import {
  type AppServices,
  Database,
  Library,
  Settings,
} from '@/electron/services/index.js';
import {
  ElectronRpc,
  type FoundGame,
  type GameRemovalProgress,
} from '@/lib/electron-rpc.js';
import {
  buildDllOverrides,
  ensureUmu,
  getEffectiveDllOverrides,
  getEffectiveLaunchEnv,
  getLibraryUmuWinePrefix,
  launchGame,
  parseLaunchArgumentsAfterCommand,
  resolveLaunchCommand,
  withUmuConfig,
} from '@/lib/umu.js';

const logger = createLogger(LOGGER_PREFIXES.electron);

/** Games running under a Steam wrapper, which the library feed doesn't see. */
const wrappedGames = new Set<number>();
const isGameRunning = (appID: number): boolean =>
  wrappedGames.has(appID) ||
  runElectronSync(
    Effect.flatMap(Library, (library) => library.isRunning(appID))
  );

/** Per-game serial queues so launches and removals cannot interleave mid-flight. */
const gameOperationQueues = new Map<number, Promise<unknown>>();

function enqueueGameOperation<T>(
  appID: number,
  operation: () => Promise<T>
): Promise<T> {
  const previous = gameOperationQueues.get(appID) ?? Promise.resolve();
  const result = previous.then(operation, operation);
  const settled = result.then(
    () => undefined,
    () => undefined
  );
  gameOperationQueues.set(appID, settled);
  void settled.then(() => {
    if (gameOperationQueues.get(appID) === settled) {
      gameOperationQueues.delete(appID);
    }
  });
  return result;
}

const deleteGuardRoots = (): DeleteGuardRoots => ({
  exact: [filesystemRoot(), homedir(), __dirname],
  subtrees: [...appMetadataSubtrees(__dirname), ...systemSubtrees()],
});

/**
 * Background deletions keyed by task id. Snapshots outlive the renderer so a
 * reload can re-query them; `done` lets shutdown wait for in-flight work.
 */
const removalTasks = new Map<
  string,
  { snapshot: GameRemovalProgress; done: Promise<void> }
>();
// Task ids stay unique when a game is re-added and removed again while its
// earlier task is still displayed.
let removalSequence = 0;

function removalTaskSnapshots(): GameRemovalProgress[] {
  return [...removalTasks.values()].map((task) => task.snapshot);
}

/** Drops finished tasks the renderer has dismissed; running ones stay. */
function dismissRemovalTasks(ids: string[]): void {
  for (const id of ids) {
    if (removalTasks.get(id)?.snapshot.status !== 'running') {
      removalTasks.delete(id);
    }
  }
}

export function hasPendingFileDeletions(): boolean {
  return [...removalTasks.values()].some(
    (task) => task.snapshot.status === 'running'
  );
}

/** Resolves once every in-flight deletion has settled. */
export function awaitPendingFileDeletions(): Promise<void> {
  return Promise.all([...removalTasks.values()].map((task) => task.done)).then(
    () => undefined
  );
}

function isNotFoundError(cause: unknown): boolean {
  return (
    typeof cause === 'object' &&
    cause !== null &&
    'code' in cause &&
    (cause as { code: unknown }).code === 'ENOENT'
  );
}

/**
 * Renames `from` to `to`, retrying briefly for transient holders such as a
 * virus scanner. Missing folders fail immediately so a gone install is not
 * retried for seconds with no UI. Throws when the directory still cannot be
 * isolated.
 */
async function moveDirectoryAside(from: string, to: string): Promise<void> {
  const attempts = 5;
  for (let attempt = 1; ; attempt++) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (cause) {
      if (isNotFoundError(cause) || attempt === attempts) {
        if (isNotFoundError(cause)) throw cause;
        throw new Error(
          `its folder could not be moved aside for deletion (${cause instanceof Error ? cause.message : String(cause)})`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

/**
 * Removes a game's files in the background. The task is registered before any
 * filesystem work so shutdown always waits for it. It first claims the
 * directory by renaming it to a hidden sibling (serialized on the per-game
 * queue so a launch cannot interleave), then deletes the isolated copy while
 * streaming throttled `game:removal-progress` events and keeping the latest
 * snapshot in `removalTasks`. `claimed` settles once the original path is free
 * so callers can return before a reinstall could collide with the deletion.
 */
function startBackgroundFileDeletion(
  appid: number,
  cwd: string,
  gameName: string
): { taskId: string; claimed: Promise<void> } {
  const taskId = `removal-${appid}-${++removalSequence}`;
  const base = { id: taskId, appID: appid, gameName };
  // The main process owns the terminal notification so it fires exactly once
  // even if the renderer reloads mid-deletion.
  const send = (
    payload: GameRemovalProgress,
    options?: { alreadyGone?: boolean }
  ) => {
    const task = removalTasks.get(taskId);
    if (task) task.snapshot = payload;
    void sendIPCMessage('game:removal-progress', payload);
    if (payload.status === 'completed') {
      if (options?.alreadyGone) {
        notifyInfo(
          `${gameName} was removed from the library. Install files were already gone.`
        );
      } else {
        notifySuccess(`${gameName} removed from library and files deleted`);
      }
    } else if (payload.status === 'error') {
      notifyError(
        `${gameName} was removed from the library, but its files could not be deleted: ${payload.error}`
      );
    }
  };
  const fail = (cause: unknown, deleted: number, total: number) => {
    logger.sync.error(
      `[library] Background file deletion failed for ${appid}:`,
      cause
    );
    send({
      ...base,
      status: 'error',
      progress: total === 0 ? 0 : (deleted / total) * 100,
      deleted,
      total,
      error: cause instanceof Error ? cause.message : String(cause),
    });
  };

  const claim = enqueueGameOperation(appid, async () => {
    if (isGameRunning(appid)) {
      throw new Error('the game is currently running');
    }
    if (!fs.existsSync(cwd)) {
      return null;
    }
    const aside = join(
      dirname(cwd),
      `.${basename(cwd)}.ogi-removing-${Date.now()}`
    );
    try {
      await moveDirectoryAside(cwd, aside);
    } catch (cause) {
      if (isNotFoundError(cause)) return null;
      throw cause;
    }
    return aside;
  });

  const done = (async () => {
    let root: string | null;
    try {
      root = await claim;
    } catch (cause) {
      fail(cause, 0, 0);
      return;
    }
    if (root === null) {
      send(
        {
          ...base,
          status: 'completed',
          progress: 100,
          deleted: 0,
          total: 0,
        },
        { alreadyGone: true }
      );
      return;
    }
    let deleted = 0;
    let total = 0;
    try {
      const entries = await fsp.readdir(root, {
        recursive: true,
        withFileTypes: true,
      });
      const files = entries.filter((entry) => !entry.isDirectory());
      // Deepest first so each directory is empty by the time it is removed.
      const directories = entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(entry.parentPath, entry.name))
        .sort((a, b) => b.length - a.length);
      total = files.length;
      send({ ...base, status: 'running', progress: 0, deleted, total });

      let lastEmit = Date.now();
      for (const file of files) {
        await fsp.rm(join(file.parentPath, file.name), { force: true });
        deleted++;
        const now = Date.now();
        if (now - lastEmit >= 200) {
          lastEmit = now;
          send({
            ...base,
            status: 'running',
            progress: (deleted / total) * 100,
            deleted,
            total,
          });
        }
      }
      // Sweep the now-empty directory tree.
      for (const directory of [...directories, root]) {
        await fsp.rmdir(directory).catch(() => undefined);
      }
      send({ ...base, status: 'completed', progress: 100, deleted, total });
    } catch (cause) {
      fail(cause, deleted, total);
    }
  })();
  removalTasks.set(taskId, {
    snapshot: { ...base, status: 'running', progress: 0, deleted: 0, total: 0 },
    done,
  });
  return {
    taskId,
    claimed: claim.then(
      () => undefined,
      () => undefined
    ),
  };
}

export type LaunchGameResult = {
  success: boolean;
  error?: string;
};

export type ExecuteWrapperResult = {
  success: boolean;
  exitCode?: number;
  signal?: string;
  error?: string;
};

/**
 * Starts the game. The caller already owns it: core's launcher by its claim,
 * the desktop by `app.reserveGame`, held across its hooks. A claim and a
 * reservation exclude each other, so a claim's `Launched` and `Exited` always
 * belong to the session it started.
 */
export function launchGameFromLibrary(
  appid: number | string,
  launchEnv?: Record<string, string>
): Effect.Effect<LaunchGameResult, LibraryError, AppServices> {
  return Effect.gen(function* () {
    logger.sync.info('[launch] Launching game', appid);

    const parsedAppId =
      typeof appid === 'number' ? appid : parseInt(String(appid), 10);
    if (Number.isNaN(parsedAppId)) {
      return { success: false, error: 'Invalid app ID' };
    }

    // Unmanaged launches run under a reservation their caller holds for the
    // whole flow (pre hooks, game, post hooks) and releases at the end.
    return yield* startGame(parsedAppId, launchEnv);
  });
}

/** Spawns the game (UMU or legacy) and reports its launch and exit. */
function startGame(
  parsedAppId: number,
  launchEnv?: Record<string, string>
): Effect.Effect<LaunchGameResult, LibraryError, AppServices> {
  return Effect.gen(function* () {
    const library = yield* Library;
    let appInfo = yield* library.get(parsedAppId);
    if (!appInfo) {
      logger.sync.info('[launch] Game not found');
      return { success: false, error: 'Game not found' };
    }

    if (
      isLinux() &&
      !appInfo.umu &&
      appInfo.launchExecutable.toLowerCase().endsWith('.exe')
    ) {
      const oldSteamAppId = yield* findSteamAppIdForGame(parsedAppId).pipe(
        Effect.mapError(
          (cause) =>
            new LibraryError({
              message: `Failed to inspect Steam shortcut: ${cause.message}`,
              gameId: parsedAppId,
            })
        )
      );
      const migration = yield* migrateToUmu(parsedAppId, oldSteamAppId);
      if (!migration.success) return migration;
      appInfo = yield* library.get(parsedAppId);
      if (!appInfo)
        return { success: false, error: 'Game disappeared during migration' };

      if (oldSteamAppId !== undefined) {
        const shortcutResult = yield* addUmuGameToSteam({
          appID: parsedAppId,
          oldSteamAppId,
        }).pipe(
          Effect.mapError(
            (cause) =>
              new LibraryError({
                message: `Failed to migrate Steam shortcut: ${cause.message}`,
                gameId: parsedAppId,
              })
          )
        );
        if (shortcutResult.status === 'cancelled') {
          logger.sync.warn(
            '[launch] Steam shortcut migration was cancelled; continuing with direct UMU launch'
          );
        }
      }
    }

    // Inside the queue so a concurrent removal cannot interleave.
    const game = appInfo;
    const launched = yield* Effect.tryPromise({
      try: () =>
        enqueueGameOperation(parsedAppId, async () => {
          return runElectronEffect(
            Effect.either(launchGame(game, __dirname, launchEnv))
          );
        }),
      catch: (cause) =>
        new LibraryError({ message: String(cause), gameId: parsedAppId }),
    });
    if (launched._tag === 'Left') {
      sendNotification({
        message: `Failed to launch game: ${launched.left.message}`,
        id: generateNotificationId(),
        type: 'error',
      });
      return { success: false, error: launched.left.message };
    }
    return { success: true };
  }).pipe(
    // The launch contract is a `LibraryError`, so database faults surface as one.
    Effect.catchTag('DatabaseError', (cause) =>
      Effect.fail(new LibraryError({ message: cause.message }))
    )
  );
}

export function executeWrapperCommandForApp(
  appid: number,
  wrapperCommand: string,
  type: 'steam-proton' | 'unknown',
  launchEnv?: Record<string, string>
): Effect.Effect<ExecuteWrapperResult, never, AppServices> {
  if (type === 'steam-proton') {
    return executeWrapperCommandForAppSteam(appid, wrapperCommand, launchEnv);
  }
  return Effect.succeed({
    success: false,
    error: 'Unsupported wrapper command type',
  });
}

/** Runs a Steam wrapper command; the caller holds the game for the flow. */
function executeWrapperCommandForAppSteam(
  appid: number,
  wrapperCommand: string,
  launchEnv?: Record<string, string>
): Effect.Effect<ExecuteWrapperResult, never, AppServices> {
  return runWrapperCommandForAppSteam(appid, wrapperCommand, launchEnv);
}

function runWrapperCommandForAppSteam(
  appid: number,
  wrapperCommand: string,
  launchEnv?: Record<string, string>
): Effect.Effect<ExecuteWrapperResult, never, AppServices> {
  return Effect.gen(function* () {
    const library = yield* Library;
    const appInfo = yield* library
      .get(appid)
      .pipe(Effect.catchTag('DatabaseError', () => Effect.succeed(null)));
    if (!appInfo) {
      return { success: false, error: 'Game not found' };
    }

    if (!wrapperCommand || wrapperCommand.trim().length === 0) {
      return { success: false, error: 'Wrapper command is empty' };
    }

    /* Built for Proton Steam */

    logger.sync.info(
      `[wrapper] Executing wrapper command for ${appInfo.name}: ${wrapperCommand}`
    );

    // Parse so paths with spaces aren't broken: split on the known verb first,
    // parse only the prefix (which may contain quoted paths), and treat
    // everything after the verb as a single path argument we replace with
    // appInfo.launchExecutable.
    const verb = 'waitforexitandrun';
    const verbWithSpaces = ` ${verb} `;
    const steamArgSeparator = ' -- ';
    const verbIndexInString = wrapperCommand.indexOf(verbWithSpaces);
    let parsed: ReturnType<typeof shellQuoteParse>;
    if (verbIndexInString !== -1) {
      const prefix = wrapperCommand.slice(0, verbIndexInString).trimEnd();
      parsed = shellQuoteParse(prefix);
      parsed.push(verb);
      // Everything after " waitforexitandrun " is the exe path (may contain spaces);
      // we replace it with the canonical path, so we don't parse the suffix.
    } else {
      parsed = shellQuoteParse(wrapperCommand);

      const firstToken =
        parsed.length > 0 && typeof parsed[0] === 'string' ? parsed[0] : '';
      const looksLikeCollapsedLauncher =
        firstToken.includes('steam-launch-wrapper') &&
        firstToken.includes(steamArgSeparator);
      if (looksLikeCollapsedLauncher) {
        const lastSeparatorInString =
          wrapperCommand.lastIndexOf(steamArgSeparator);
        if (lastSeparatorInString !== -1) {
          const prefix = wrapperCommand
            .slice(0, lastSeparatorInString)
            .trimEnd();
          parsed = shellQuoteParse(prefix);
          parsed.push('--');
        }
      }
    }

    // Some Steam wrapper payloads arrive with a Proton executable path split
    // across tokens (for example: ".../common/Proton", "-", "Experimental/proton").
    // Recombine those segments so the wrapped launcher gets a valid executable path.
    const normalizeSplitProtonExecutable = (
      tokens: ReturnType<typeof shellQuoteParse>
    ): ReturnType<typeof shellQuoteParse> => {
      const normalized: ReturnType<typeof shellQuoteParse> = [];
      for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i];
        if (typeof token !== 'string') {
          normalized.push(token);
          continue;
        }

        const isSplitProtonStart =
          token.includes('/steamapps/common/Proton') &&
          !token.includes('/proton') &&
          !token.endsWith('/proton');

        if (!isSplitProtonStart) {
          normalized.push(token);
          continue;
        }

        let merged = token;
        let j = i + 1;
        while (j < tokens.length) {
          const next = tokens[j];
          if (typeof next !== 'string' || next === '--' || next === verb) {
            break;
          }
          merged += ` ${next}`;
          j += 1;
          if (merged.includes('/proton') || merged.endsWith('/proton')) {
            break;
          }
        }

        normalized.push(merged);
        i = j - 1;
      }

      return normalized;
    };

    parsed = normalizeSplitProtonExecutable(parsed);

    if (parsed.length === 0) {
      return { success: false, error: 'Wrapper command could not be parsed' };
    }
    const verbIndex = parsed.findIndex((x) => x === verb);
    const fixedArgs =
      verbIndex === -1
        ? [...parsed, appInfo.launchExecutable]
        : [...parsed.slice(0, verbIndex + 1), appInfo.launchExecutable];
    const wrappedCommand = parsed[0].toString();
    // for launch arguments, get everything after the %command% to include. not just replacing
    const launchArguments = parseLaunchArgumentsAfterCommand(
      appInfo.launchArguments
    );

    // If %command% is missing and launchArguments is empty, fall back to normal parser
    // to preserve wrapper launch tokens like WINEPREFIX=/path --fullscreen
    const effectiveLaunchArguments =
      launchArguments.length === 0
        ? resolveLaunchCommand(
            appInfo.launchExecutable,
            appInfo.launchArguments
          ).args
        : launchArguments;

    const wrappedArgv = [
      ...fixedArgs.slice(1).map((x) => x.toString()),
      ...effectiveLaunchArguments,
    ];

    logger.sync.info(
      `[wrapper] Resolved exec for ${
        appInfo.name
      }: command=${wrappedCommand} args=${JSON.stringify(wrappedArgv)}`
    );

    return yield* Effect.async<ExecuteWrapperResult>((resume) => {
      const effectiveLaunchEnv = getEffectiveLaunchEnv(appInfo);
      const effectiveDllOverrides = getEffectiveDllOverrides(appInfo);
      const dllOverrideString = buildDllOverrides(effectiveDllOverrides);
      const baseEnv = {
        ...process.env,
        ...(launchEnv ?? {}),
        ...effectiveLaunchEnv,
        PROTON_LOG: '1',
      };
      const env = appInfo.umu
        ? {
            ...baseEnv,
            STEAM_COMPAT_DATA_PATH: getLibraryUmuWinePrefix(appInfo),
            WINEPREFIX: getLibraryUmuWinePrefix(appInfo),
            ...(dllOverrideString
              ? { WINEDLLOVERRIDES: dllOverrideString }
              : {}),
          }
        : baseEnv;

      const wrappedChild = spawn(wrappedCommand, wrappedArgv, {
        cwd: appInfo.cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      wrappedGames.add(appid);

      wrappedChild.stdout?.on('data', (data) => {
        logger.sync.info(`[wrapper stdout] ${data}`);
      });

      wrappedChild.stderr?.on('data', (data) => {
        logger.sync.error(`[wrapper stderr] ${data}`);
      });

      wrappedChild.on('error', (error) => {
        logger.sync.error(
          '[wrapper] Failed to execute wrapper command:',
          error
        );
        wrappedGames.delete(appid);
        resume(Effect.succeed({ success: false, error: error.message }));
      });

      wrappedChild.on('close', (code, signal) => {
        wrappedGames.delete(appid);
        if (code === 0) {
          resume(Effect.succeed({ success: true, exitCode: 0 }));
          return;
        }

        const error = `Wrapped command exited with code ${code ?? 'null'}${
          signal ? ` (signal: ${signal})` : ''
        }`;
        logger.sync.error(`[wrapper] ${error}`);
        resume(
          Effect.succeed({
            success: false,
            error,
            exitCode: code ?? undefined,
            signal: signal ?? undefined,
          })
        );
      });
    });
  });
}

// Only a definitely absent path counts as missing; permission or transient
// errors, or a drive that doesn't answer within a few seconds, leave the game
// alone.
function isMissingPath(path: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    fsp.access(path).then(
      () => false,
      (error: NodeJS.ErrnoException) =>
        error.code === 'ENOENT' || error.code === 'ENOTDIR'
    ),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), 5000);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Removable media mount points, where swapped SD cards and drives appear.
 * SteamOS mounts SD cards at either `/run/media/<device>` or
 * `/run/media/<user>/<label>` depending on the version.
 */
function removableMediaRoots(): string[] {
  if (process.platform === 'darwin') return ['/Volumes'];
  if (process.platform !== 'linux') return [];
  const user = getCurrentUsername();
  return user ? ['/run/media', `/media/${user}`] : ['/run/media'];
}

/**
 * Folders that may hold games: download locations, the folders installed
 * games sit in, and removable media. Anything broad enough to contain home or
 * app data is dropped since it would mean scanning the whole drive.
 */
const gameSearchRoots = Effect.gen(function* () {
  const database = yield* Database;
  const { fileDownloadLocation } = yield* (yield* Settings).get;
  const games = yield* (yield* Library).list;
  return [
    fileDownloadLocation,
    ...sessionDownloadLocations,
    ...(yield* database.downloadRoots.list),
    ...games.filter((game) => game.cwd).map((game) => dirname(game.cwd)),
  ]
    .filter(
      (root) => root.trim() !== '' && !isUnsafeDownloadLocation(root, __dirname)
    )
    .concat(removableMediaRoots());
});

// Game folders handed to the renderer by the last scan; imports must name one.
let lastFoundGames = new Map<string, FoundGame>();
let manifestsBackfilled = false;

/**
 * Saves a set-up game, configuring UMU for Windows games on Linux. Reports
 * when redistributables still need installing (the pipeline runs them next).
 */
export const insertApp = (
  data: LibraryInfo & { redistributables?: { name: string; path: string }[] }
) =>
  Effect.gen(function* () {
    const library = yield* Library;
    const info = yield* Effect.try({
      try: () => withUmuConfig(data),
      catch: (cause) =>
        new LibraryError({ message: String(cause), gameId: data.appID }),
    });
    if (info.umu) {
      const umuRun = yield* Effect.either(ensureUmu(__dirname));
      if (umuRun._tag === 'Left') {
        sendNotification({
          message: 'Failed to install UMU',
          id: generateNotificationId(),
          type: 'error',
        });
        yield* library.save({ ...info, umu: undefined });
        return 'setup-failed';
      }
    }
    yield* library.save(info);
    if (info.redistributables?.length) return 'setup-prefix-required';
    if (info.umu) yield* Effect.forkDaemon(addDeckGameToSteam(info.appID));
    return 'setup-success';
  });

/** Points an installed game at its updated files; `app-not-found` if it is gone. */
export const updateAppVersion = (data: {
  appID: number;
  version: string;
  cwd: string;
  launchExecutable: string;
  launchArguments?: string;
  addonSource?: string;
  umu?: LibraryInfo['umu'];
  launchEnv?: LibraryInfo['launchEnv'];
}) =>
  Effect.gen(function* () {
    const library = yield* Library;
    const existing = yield* library.get(data.appID);
    if (!existing) return 'app-not-found';

    const requestedUmu = withUmuConfig({
      ...existing,
      launchExecutable: data.launchExecutable,
      umu: data.umu ?? existing.umu,
    }).umu;
    const updates: Partial<LibraryInfo> = {
      version: data.version,
      cwd: data.cwd,
      launchExecutable: data.launchExecutable,
      ...(data.addonSource !== undefined
        ? { addonsource: data.addonSource }
        : {}),
      ...(data.launchEnv !== undefined ? { launchEnv: data.launchEnv } : {}),
      ...(data.launchArguments !== undefined
        ? { launchArguments: data.launchArguments }
        : {}),
      ...(requestedUmu
        ? {
            umu: {
              ...existing.umu,
              ...requestedUmu,
              winePrefixPath:
                existing.umu?.winePrefixPath ?? requestedUmu.winePrefixPath,
            },
          }
        : {}),
    };
    let appData = existing;

    if (requestedUmu && !existing.umu) {
      logger.sync.info('[update] Migrating game from legacy to UMU mode');
      const oldSteamAppId = yield* findSteamAppIdForGame(data.appID);
      const migrationResult = yield* migrateToUmu(
        data.appID,
        oldSteamAppId,
        updates
      );
      if (!migrationResult.success || !migrationResult.libraryInfo) {
        return yield* Effect.fail(
          new LibraryError({
            message: migrationResult.error ?? 'Failed to migrate game to UMU',
            gameId: data.appID,
          })
        );
      }
      appData = migrationResult.libraryInfo;
    } else {
      Object.assign(appData, updates);
    }

    yield* library.save({ ...appData, appID: data.appID });
    return 'success';
  });

export function registerLibraryHandlers() {
  // The desktop holds the game with `reserveGame` from before its pre hooks.
  // Once the game starts, the main process owns ending that session (post
  // hooks, then release), so a closed window can't leave the game locked.
  const launchGame = ipcProcedure(
    ElectronRpc.app.launchGame,
    ipcServiceBoundary((_, appid: string, token: string) =>
      Effect.gen(function* () {
        const appID = Number(appid);
        // From here the session, not the window, owns the hold.
        dropWindowHold(token);
        const session = yield* finishOnExit(appID, token);
        const result = yield* launchGameFromLibrary(appID).pipe(
          Effect.onError(() => session.cancel)
        );
        if (!result.success) {
          yield* session.cancel;
          return yield* Effect.fail(
            new LibraryError({
              message: result.error ?? 'Failed to launch game',
            })
          );
        }
        // A shortcut window closes on this, not on `game:exit`: an addon's
        // post hook may still need it for a form.
        yield* Effect.forkDaemon(
          session.ended.pipe(
            Effect.flatMap(() =>
              Effect.promise(() =>
                sendIPCMessage('game:session-ended', { id: appID })
              )
            )
          )
        );
      })
    )
  );

  const reserveGame = ipcProcedure(
    ElectronRpc.app.reserveGame,
    ipcServiceBoundary((_, appid: number) =>
      Effect.flatMap(Library, (library) => library.reserve(appid)).pipe(
        Effect.tap((token) => token && holdForWindow(appid, token))
      )
    )
  );
  const releaseGame = ipcProcedure(
    ElectronRpc.app.releaseGame,
    ipcServiceBoundary((_, appid: number, token: string) =>
      Effect.flatMap(Library, (library) =>
        library.unreserve(appid, token)
      ).pipe(Effect.tap(() => dropWindowHold(token)))
    )
  );

  const executeWrapperCommand = ipcProcedure(
    ElectronRpc.app.executeWrapperCommand,
    ipcServiceBoundary(
      (_, appid: number, wrapperCommand: string, token: string) =>
        whileWrapped(token, runWrapperCommandForAppSteam(appid, wrapperCommand))
    )
  );

  const removeApp = ipcProcedure(
    ElectronRpc.app.removeApp,
    ipcServiceBoundary((_, appid: number, onlyIfMissing?: boolean) =>
      Effect.gen(function* () {
        const library = yield* Library;
        const appInfo = yield* library.get(appid);
        if (!appInfo) return { status: 'success' as const };
        // Re-checked here since the folder may have come back (e.g. a drive
        // reconnected) after the renderer reported it missing. A game with no
        // path is never "missing", so it's kept too.
        const { cwd } = appInfo;
        if (
          onlyIfMissing &&
          (!cwd || !(yield* Effect.promise(() => isMissingPath(cwd))))
        ) {
          return {
            status: 'cancelled' as const,
            message: 'Its install folder was found again, so it was kept.',
          };
        }

        let detectedSteamAppId =
          appInfo.umu?.steamShortcutId ?? appInfo.umu?.steamShortcutReaddId;
        let steamCleanupWarning: string | undefined;
        if (detectedSteamAppId === undefined) {
          const lookup = yield* Effect.either(findSteamAppIdForGame(appid));
          if (lookup._tag === 'Right') {
            detectedSteamAppId = lookup.right;
          } else {
            steamCleanupWarning = `The game was removed from the library, but its Steam shortcut could not be inspected: ${lookup.left.message}`;
          }
        }
        return yield* Effect.acquireUseRelease(
          library.stageRemoval(appid).pipe(
            Effect.mapError(
              (cause) =>
                new FileSystemError({
                  message: 'Could not stage the library removal',
                  cause,
                })
            )
          ),
          (removal) =>
            Effect.gen(function* () {
              let warning = steamCleanupWarning;
              if (detectedSteamAppId !== undefined) {
                const steamResult = yield* Effect.either(
                  runSteamMutationWithConfirmation('remove', {
                    appID: appid,
                    oldSteamAppId: detectedSteamAppId,
                    libraryInfo: appInfo,
                    persistMetadata: false,
                  })
                );
                if (steamResult._tag === 'Left') {
                  warning = `The game was removed from the library, but its Steam shortcut could not be removed: ${steamResult.left.message}`;
                } else if (steamResult.right.status === 'cancelled') {
                  yield* Effect.try({
                    try: removal.rollback,
                    catch: (cause) =>
                      new FileSystemError({
                        message: 'Could not restore the staged library removal',
                        cause,
                      }),
                  });
                  return steamResult.right;
                }
              }

              yield* Effect.sync(removal.commit);

              // Missing-game cleanup drops only the entry so a folder that
              // reappears mid-removal is never deleted.
              if (onlyIfMissing) {
                return { status: 'success' as const, warning };
              }

              // Delete the game folder lazily in the background; a skipped
              // deletion is a warning, not a failed removal (the library entry
              // is already gone), and a failed one is reported by the task.
              // Wait only for the folder to be claimed so a reinstall started
              // after this returns can never collide with the deletion.
              let fileWarning: string | undefined;
              let deletionTaskId: string | undefined;
              const otherGames = yield* library.list;
              const deletionPlan = planGameFileDeletion({
                cwd: appInfo.cwd,
                appID: appid,
                running: isGameRunning(appid),
                otherGames,
                roots: deleteGuardRoots(),
                pathExists: (path) => fs.existsSync(path),
              });
              if (deletionPlan.kind === 'skip') {
                fileWarning = deletionPlan.warning;
                // The files stay, so keep them from being offered back.
                if (appInfo.cwd) {
                  yield* removeManifest(appInfo.cwd, appid);
                }
              } else if (appInfo.cwd) {
                const cwd = appInfo.cwd;
                const deletion = yield* Effect.sync(() =>
                  startBackgroundFileDeletion(appid, cwd, appInfo.name)
                );
                yield* Effect.promise(() => deletion.claimed);
                deletionTaskId = deletion.taskId;
              }

              return {
                status: 'success' as const,
                warning:
                  [warning, fileWarning].filter(Boolean).join(' ') || undefined,
                deletionTaskId,
              };
            }),
          (removal) =>
            Effect.try({
              try: removal.rollback,
              catch: (cause) =>
                new FileSystemError({
                  message: 'Could not restore the staged library removal',
                  cause,
                }),
            }).pipe(
              Effect.catchAll((error) =>
                logger.error('[library] Could not roll back removal', error)
              )
            )
        );
      })
    )
  );

  const getRemovalTasks = ipcProcedure(
    ElectronRpc.app.getRemovalTasks,
    ipcServiceBoundary(() => Effect.succeed(removalTaskSnapshots()))
  );

  const clearRemovalTasks = ipcProcedure(
    ElectronRpc.app.clearRemovalTasks,
    ipcServiceBoundary((_, ids: string[]) =>
      Effect.sync(() => dismissRemovalTasks(ids))
    )
  );

  const insertAppProcedure = ipcProcedure(
    ElectronRpc.app.insertApp,
    ipcServiceBoundary(
      (
        _,
        data: LibraryInfo & {
          redistributables?: { name: string; path: string }[];
        }
      ) => insertApp(data)
    )
  );

  // Async checks so a slow or unmounted drive never blocks the renderer.
  const getMissingApps = ipcProcedure(
    ElectronRpc.app.getMissingApps,
    ipcServiceBoundary(() =>
      Effect.flatMap(Library, (library) => library.list).pipe(
        Effect.flatMap((games) =>
          Effect.filter(
            games,
            ({ cwd }) =>
              cwd
                ? Effect.promise(() => isMissingPath(cwd))
                : Effect.succeed(false),
            { concurrency: 'unbounded' }
          )
        )
      )
    )
  );

  const findGamesOnDisk = ipcProcedure(
    ElectronRpc.app.findGamesOnDisk,
    ipcServiceBoundary((_, folder?: string) =>
      Effect.gen(function* () {
        const library = yield* Library;
        // Games installed before manifests existed get theirs on first scan.
        if (!manifestsBackfilled) {
          manifestsBackfilled = true;
          yield* Effect.forkDaemon(writeManifests(library.list));
        }
        const roots = yield* gameSearchRoots;
        const found = yield* findManifests(folder ? [...roots, folder] : roots);
        const games = yield* library.list;
        const results = new Map<string, FoundGame>();
        for (const { path, game } of found) {
          const existing = games.find((entry) => entry.appID === game.appID);
          if (existing) {
            // Already installed here or somewhere that still exists.
            if (
              !existing.cwd ||
              normalizeDeletePath(existing.cwd) === normalizeDeletePath(path) ||
              !(yield* Effect.promise(() => isMissingPath(existing.cwd)))
            ) {
              continue;
            }
          }
          const result: FoundGame = existing
            ? { path, game, movedFrom: existing.cwd }
            : { path, game };
          // Copies of one game on several drives are offered once.
          if (![...results.values()].some((r) => r.game.appID === game.appID)) {
            results.set(normalizeDeletePath(path), result);
          }
        }
        lastFoundGames = results;
        return [...results.values()];
      })
    )
  );

  const importGamesFromDisk = ipcProcedure(
    ElectronRpc.app.importGamesFromDisk,
    ipcServiceBoundary((_, paths: string[]) =>
      Effect.gen(function* () {
        const library = yield* Library;
        const errors: string[] = [];
        let imported = 0;
        for (const path of paths) {
          const found = lastFoundGames.get(normalizeDeletePath(path));
          // Re-read so a folder that changed since the scan is not trusted.
          const game = found ? yield* readManifest(found.path) : null;
          if (!found || !game) {
            errors.push(`${path}: no longer contains a game`);
            continue;
          }
          // Only import the game the user was shown.
          if (game.appID !== found.game.appID) {
            errors.push(`${path}: the game changed since it was found`);
            continue;
          }
          const existing = yield* library.get(game.appID);
          if (
            existing?.cwd &&
            !(yield* Effect.promise(() => isMissingPath(existing.cwd)))
          ) {
            errors.push(`${game.name}: already in your library`);
            continue;
          }
          // A moved game keeps its machine-specific setup (prefix, Steam
          // shortcut); a new one starts from the manifest.
          const info = yield* Effect.sync(() =>
            withUmuConfig(existing ? relocateGame(existing, found.path) : game)
          );
          const saved = yield* Effect.either(library.save(info));
          if (saved._tag === 'Left') {
            errors.push(`${info.name}: ${saved.left.message}`);
            continue;
          }
          lastFoundGames.delete(normalizeDeletePath(path));
          imported++;
          if (!existing) {
            yield* Effect.forkDaemon(addDeckGameToSteam(info.appID));
          }
        }
        return { imported, errors };
      })
    )
  );

  const updateAppVersionProcedure = ipcProcedure(
    ElectronRpc.app.updateAppVersion,
    ipcServiceBoundary(
      (
        _,
        appID: number,
        version: string,
        cwd: string,
        launchExecutable: string,
        launchArguments?: string,
        addonSource?: string,
        umu?: LibraryInfo['umu'],
        launchEnv?: LibraryInfo['launchEnv']
      ) =>
        updateAppVersion({
          appID,
          version,
          cwd,
          launchExecutable,
          launchArguments,
          addonSource,
          umu,
          launchEnv,
        })
    )
  );

  const configureGame = ipcProcedure(
    ElectronRpc.app.configureGame,
    ipcServiceBoundary(
      (
        _,
        appID: number,
        settings: {
          cwd: string;
          launchExecutable: string;
          launchArguments?: string;
          dllOverrides?: string[];
          protonVersion?: string;
        }
      ) =>
        Effect.gen(function* () {
          const library = yield* Library;
          const appInfo = yield* library.get(appID);
          if (!appInfo) return 'app-not-found';

          appInfo.cwd = settings.cwd;
          appInfo.launchExecutable = settings.launchExecutable;
          if (settings.launchArguments === undefined) {
            delete appInfo.launchArguments;
          } else {
            appInfo.launchArguments = settings.launchArguments;
          }

          if (appInfo.umu) {
            if (
              settings.dllOverrides === undefined ||
              settings.dllOverrides.length === 0
            ) {
              delete appInfo.umu.dllOverrides;
            } else {
              appInfo.umu.dllOverrides = settings.dllOverrides;
            }
            // 'umu-proton' is umu's own default, so it is stored as "unset".
            if (
              settings.protonVersion === undefined ||
              settings.protonVersion === 'umu-proton'
            ) {
              delete appInfo.umu.protonVersion;
            } else {
              appInfo.umu.protonVersion = settings.protonVersion;
            }
          }

          yield* library.save({ ...appInfo, appID });
          return 'success';
        })
    )
  );

  return router(
    launchGame,
    executeWrapperCommand,
    reserveGame,
    releaseGame,
    removeApp,
    getRemovalTasks,
    clearRemovalTasks,
    insertAppProcedure,
    getMissingApps,
    findGamesOnDisk,
    importGamesFromDisk,
    updateAppVersionProcedure,
    configureGame
  );
}
