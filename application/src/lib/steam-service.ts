import * as fs from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { LibraryInfo } from '@ogi-sdk/connect';
import { Events, Library, Prompts } from '@ogi-sdk/core';
import {
  ConfigError,
  type DatabaseError,
  GameNotFound,
  SteamRunningError,
  SteamShortcutConflictError,
  SteamShortcutNotFoundError,
  SteamVdfParseError,
  SteamVdfWriteError,
} from '@ogi-sdk/errors';
import { Context, Effect, Layer } from 'effect';
import { getCurrentUsername, getOgiExecutablePath } from './platform.js';
import { Settings } from './settings-service.js';
import {
  copySteamGridArtwork,
  downloadSteamGridArtwork,
} from './steam-grid-db.js';
import {
  type SteamLocation,
  SteamRepository,
  type SteamRepositoryError,
  SteamRepositoryLive,
} from './steam-installation.js';
import {
  getSteamInstallationKind,
  runWithSteamLifecycle,
  type SteamInstallationKind,
  SteamProcess,
  type SteamProcessFailure,
  SteamProcessLive,
} from './steam-process.js';
import {
  findOwnedShortcut,
  quoteSteamPath,
  readShortcuts,
  removeOwnedShortcut,
  upsertShortcut,
} from './steam-shortcuts.js';
import {
  serializeBinaryVdf,
  updateSteamCompatToolMapping,
} from './steam-vdf.js';

export function getLegacyVersionedGameName(
  name: string,
  version?: string | null
): string {
  if (!version?.trim()) return name;
  return `${name} (${version})`;
}

export type SteamServiceError =
  | ConfigError
  | DatabaseError
  | GameNotFound
  | SteamRepositoryError
  | SteamProcessFailure
  | SteamRunningError
  | SteamShortcutConflictError
  | SteamShortcutNotFoundError
  | SteamVdfParseError
  | SteamVdfWriteError;

export type SteamMutationResult = {
  status: 'success';
  steamAppId?: number;
  installation: SteamInstallationKind;
  warning?: string;
};

export type SteamShortcutLookup = {
  appId: number;
  installation: SteamInstallationKind;
};

export interface SteamMutationOptions {
  appID: number;
  oldSteamAppId?: number;
  allowSteamShutdown?: boolean;
  libraryInfo?: LibraryInfo;
  persistMetadata?: boolean;
}

// The service layer is provided at separate IPC runtime boundaries, so this
// module-level semaphore keeps Steam closed for one complete mutation at a time.
const steamMutationLock = Effect.unsafeMakeSemaphore(1);

// The service tag exposes effects with no remaining requirements, so the
// library is resolved once when the layer is built and closed over here.
const makeLoadGame =
  (library: Context.Tag.Service<Library>) =>
  (
    appID: number
  ): Effect.Effect<LibraryInfo, GameNotFound | SteamVdfParseError> =>
    library.require(appID).pipe(
      Effect.catchTag('DatabaseError', (cause) =>
        Effect.fail(
          new SteamVdfParseError({
            message: `Could not read library metadata for game ${appID}`,
            path: 'library',
            cause,
          })
        )
      )
    );

const makeSaveGame =
  (library: Context.Tag.Service<Library>) =>
  (
    appID: number,
    appInfo: LibraryInfo
  ): Effect.Effect<void, SteamVdfWriteError> =>
    library.save({ ...appInfo, appID }).pipe(
      Effect.mapError(
        (cause) =>
          new SteamVdfWriteError({
            message: `Could not save Steam shortcut metadata for game ${appID}`,
            path: 'library',
            cause,
          })
      )
    );

export class SteamService extends Context.Tag('SteamService')<
  SteamService,
  {
    readonly lookup: (
      appID: number,
      oldSteamAppId?: number
    ) => Effect.Effect<SteamShortcutLookup, SteamServiceError>;
    readonly add: (
      options: SteamMutationOptions
    ) => Effect.Effect<SteamMutationResult, SteamServiceError>;
    readonly remove: (
      options: SteamMutationOptions
    ) => Effect.Effect<SteamMutationResult, SteamServiceError>;
  }
>() {}

export const SteamServiceLive: Layer.Layer<
  SteamService,
  never,
  SteamRepository | SteamProcess | Library | Settings
> = Layer.effect(
  SteamService,
  Effect.gen(function* () {
    const repository = yield* SteamRepository;
    const steamProcess = yield* SteamProcess;
    const library = yield* Library;
    const settings = yield* Settings;
    const loadGame = makeLoadGame(library);
    const saveGame = makeSaveGame(library);

    const identityFor = (
      appID: number,
      appInfo: LibraryInfo,
      oldSteamAppId?: number
    ) => {
      const ogiExecutable = getOgiExecutablePath();
      const executable =
        process.platform === 'linux' ? appInfo.launchExecutable : ogiExecutable;
      return {
        gameId: appID,
        knownAppId:
          oldSteamAppId ??
          appInfo.umu?.steamShortcutReaddId ??
          appInfo.umu?.steamShortcutId,
        executable,
        legacyExecutables: [
          process.platform === 'linux'
            ? ogiExecutable
            : appInfo.launchExecutable,
          appInfo.umu?.steamShortcutLegacyExecutable,
        ].filter((value): value is string => value !== undefined),
        legacyNames: [
          getLegacyVersionedGameName(appInfo.name, appInfo.version),
          appInfo.name,
          appInfo.umu?.steamShortcutLegacyName,
        ].filter((value): value is string => value !== undefined),
      };
    };

    const lookupShortcut = (
      appID: number,
      appInfo: LibraryInfo,
      oldSteamAppId?: number
    ) =>
      Effect.gen(function* () {
        const locations = yield* repository.locateAll;
        const matches = new Map<
          string,
          { appId: number; location: SteamLocation }
        >();
        let inspectionFailure:
          | SteamShortcutConflictError
          | SteamVdfParseError
          | SteamVdfWriteError
          | undefined;

        for (const location of locations) {
          const document = yield* Effect.either(
            repository.readShortcuts(location)
          );
          if (document._tag === 'Left') {
            inspectionFailure ??= document.left;
            continue;
          }
          const shortcut = yield* Effect.either(
            Effect.try({
              try: () =>
                findOwnedShortcut(
                  readShortcuts(serializeBinaryVdf(document.right.root))
                    .shortcuts,
                  identityFor(appID, appInfo, oldSteamAppId)
                ),
              catch: (cause) =>
                cause instanceof SteamShortcutConflictError
                  ? cause
                  : new SteamVdfParseError({
                      message: 'Could not inspect Steam shortcuts',
                      path: document.right.shortcutsPath,
                      cause,
                    }),
            })
          );
          if (shortcut._tag === 'Left') {
            inspectionFailure ??= shortcut.left;
          } else if (shortcut.right) {
            const shortcutsPath = document.right.shortcutsPath;
            const canonicalPath = yield* Effect.try({
              try: () =>
                fs.existsSync(shortcutsPath)
                  ? fs.realpathSync.native(shortcutsPath)
                  : resolve(shortcutsPath),
              catch: (cause) =>
                new SteamVdfParseError({
                  message: `Could not resolve ${shortcutsPath}`,
                  path: shortcutsPath,
                  cause,
                }),
            });
            const existingMatch = matches.get(canonicalPath);
            if (existingMatch && existingMatch.appId !== shortcut.right.appId) {
              return yield* Effect.fail(
                new SteamShortcutConflictError({
                  message: `Steam shortcut data for game ${appID} is inconsistent`,
                  gameId: appID,
                })
              );
            }
            matches.set(canonicalPath, {
              appId: shortcut.right.appId,
              location,
            });
          }
        }

        if (matches.size > 1) {
          return yield* Effect.fail(
            new SteamShortcutConflictError({
              message: `Multiple Steam users contain a shortcut for game ${appID}`,
              gameId: appID,
            })
          );
        }
        const [match] = matches.values();
        if (match) return match;
        if (inspectionFailure) return yield* Effect.fail(inspectionFailure);
        return yield* Effect.fail(
          new SteamShortcutNotFoundError({
            message: `Could not find the Steam shortcut for ${appInfo.name}`,
            gameId: appID,
          })
        );
      });

    const lookup = (appID: number, oldSteamAppId?: number) =>
      Effect.gen(function* () {
        const appInfo = yield* loadGame(appID);
        const shortcut = yield* lookupShortcut(appID, appInfo, oldSteamAppId);
        return {
          appId: shortcut.appId,
          installation: getSteamInstallationKind(shortcut.location.root),
        };
      });

    const addUnlocked = (options: SteamMutationOptions) =>
      Effect.gen(function* () {
        const appInfo = yield* loadGame(options.appID);
        const existing = yield* Effect.either(
          lookupShortcut(options.appID, appInfo, options.oldSteamAppId)
        );
        const location =
          existing._tag === 'Right'
            ? existing.right.location
            : existing.left instanceof SteamShortcutNotFoundError
              ? yield* repository.locate
              : yield* Effect.fail(existing.left);
        const installation = getSteamInstallationKind(location.root);
        const appName = appInfo.name;
        const oldAppId =
          existing._tag === 'Right'
            ? existing.right.appId
            : (options.oldSteamAppId ??
              appInfo.umu?.steamShortcutReaddId ??
              appInfo.umu?.steamShortcutId);
        const compatibilityTool =
          process.platform === 'linux'
            ? yield* settings.steamCompatibilityTool
            : undefined;
        const ogiExecutable = getOgiExecutablePath();
        const startDir =
          appInfo.cwd.trim() || dirname(appInfo.launchExecutable);
        const launchOptions = `${quoteSteamPath(ogiExecutable)} --game-id=${options.appID} --no-sandbox -- %command%`;
        const mutation = repository.modifyShortcuts(
          location,
          ({
            root,
            shortcutsPath,
            configPath,
            configSource,
            commit,
            rollback,
          }) =>
            Effect.gen(function* () {
              const upserted = yield* Effect.try({
                try: () =>
                  upsertShortcut(root, {
                    ...identityFor(
                      options.appID,
                      appInfo,
                      options.oldSteamAppId
                    ),
                    appName,
                    startDir:
                      process.platform === 'linux'
                        ? startDir
                        : dirname(ogiExecutable),
                    launchOptions:
                      process.platform === 'linux'
                        ? launchOptions
                        : `--game-id=${options.appID} --no-sandbox`,
                    tags: ['OpenGameInstaller'],
                  }),
                catch: (cause) =>
                  cause instanceof SteamShortcutConflictError
                    ? cause
                    : new SteamVdfParseError({
                        message: 'Could not update the Steam shortcut document',
                        path: shortcutsPath,
                        cause,
                      }),
              });
              let updatedConfig = configSource;
              if (process.platform === 'linux') {
                const compatibilityUpdate = yield* Effect.try({
                  try: () => {
                    let source = configSource;
                    if (oldAppId !== undefined && oldAppId !== upserted.appId) {
                      source = updateSteamCompatToolMapping(
                        source,
                        oldAppId,
                        null
                      );
                    }
                    return updateSteamCompatToolMapping(
                      source,
                      upserted.appId,
                      compatibilityTool ? compatibilityTool : null
                    );
                  },
                  catch: (cause) =>
                    new SteamVdfParseError({
                      message: 'Could not update Steam compatibility settings',
                      path: configPath,
                      cause,
                    }),
                });
                updatedConfig = compatibilityUpdate;
              }
              yield* commit(
                process.platform === 'linux'
                  ? { configSource: updatedConfig }
                  : undefined
              );
              if (appInfo.umu) {
                appInfo.umu.steamShortcutId = upserted.appId;
                delete appInfo.umu.steamShortcutReaddId;
                delete appInfo.umu.steamShortcutLegacyExecutable;
                delete appInfo.umu.steamShortcutLegacyName;
                const saved = yield* Effect.either(
                  saveGame(options.appID, appInfo)
                );
                if (saved._tag === 'Left') {
                  yield* rollback;
                  return yield* Effect.fail(saved.left);
                }
              }
              return upserted.appId;
            })
        );
        const operation = Effect.gen(function* () {
          const appId = yield* mutation;
          const warnings: string[] = [];
          const copiedArtwork = yield* Effect.either(
            copySteamGridArtwork({
              oldAppId,
              newAppId: appId,
              userdataPath: location.user.userdataPath,
            })
          );
          if (copiedArtwork._tag === 'Left') {
            warnings.push(copiedArtwork.left.message);
          }
          const downloadedArtwork = yield* Effect.either(
            downloadSteamGridArtwork({
              appName,
              appId,
              userdataPath: location.user.userdataPath,
            }).pipe(Effect.provideService(Settings, settings))
          );
          if (downloadedArtwork._tag === 'Left') {
            warnings.push(downloadedArtwork.left.message);
          }
          return {
            appId,
            artworkWarning: warnings.join(' ') || undefined,
          };
        });
        const committed = yield* runWithSteamLifecycle({
          allowSteamShutdown: options.allowSteamShutdown ?? false,
          status: steamProcess.status(installation),
          shutdownAndWait: steamProcess.shutdownAndWait(installation),
          startAndWait: steamProcess.startAndWait(installation),
          operation,
        });
        return {
          status: 'success' as const,
          steamAppId: committed.value.appId,
          installation,
          warning:
            [committed.restartWarning, committed.value.artworkWarning]
              .filter(Boolean)
              .join(' ') || undefined,
        };
      });

    const removeUnlocked = (options: SteamMutationOptions) =>
      Effect.gen(function* () {
        const appInfo = options.libraryInfo ?? (yield* loadGame(options.appID));
        const existing = yield* Effect.either(
          lookupShortcut(options.appID, appInfo, options.oldSteamAppId)
        );
        const location =
          existing._tag === 'Right'
            ? existing.right.location
            : existing.left instanceof SteamShortcutNotFoundError
              ? yield* repository.locate
              : yield* Effect.fail(existing.left);
        const installation = getSteamInstallationKind(location.root);
        const mutation = repository.modifyShortcuts(
          location,
          ({
            root,
            shortcutsPath,
            configPath,
            configSource,
            commit,
            rollback,
          }) =>
            Effect.gen(function* () {
              const removed = yield* Effect.try({
                try: () =>
                  removeOwnedShortcut(
                    root,
                    identityFor(options.appID, appInfo, options.oldSteamAppId)
                  ),
                catch: (cause) =>
                  cause instanceof SteamShortcutConflictError
                    ? cause
                    : new SteamVdfParseError({
                        message:
                          'Could not inspect the Steam shortcut document',
                        path: shortcutsPath,
                        cause,
                      }),
              });
              const mappingAppId =
                removed.appId ??
                options.oldSteamAppId ??
                appInfo.umu?.steamShortcutReaddId ??
                appInfo.umu?.steamShortcutId;
              const updatedConfig = yield* Effect.try({
                try: () =>
                  process.platform === 'linux' && mappingAppId !== undefined
                    ? updateSteamCompatToolMapping(
                        configSource,
                        mappingAppId,
                        null
                      )
                    : configSource,
                catch: (cause) =>
                  new SteamVdfParseError({
                    message: 'Could not update Steam compatibility settings',
                    path: configPath,
                    cause,
                  }),
              });
              const configChanged = updatedConfig !== configSource;
              const committed = removed.removed || configChanged;
              if (committed) {
                yield* commit(
                  process.platform === 'linux' && configChanged
                    ? { configSource: updatedConfig }
                    : undefined
                );
              }
              if (
                appInfo.umu?.steamShortcutId !== undefined ||
                appInfo.umu?.steamShortcutReaddId !== undefined
              ) {
                delete appInfo.umu.steamShortcutId;
                delete appInfo.umu.steamShortcutReaddId;
                delete appInfo.umu.steamShortcutLegacyExecutable;
                delete appInfo.umu.steamShortcutLegacyName;
                if (options.persistMetadata !== false) {
                  const saved = yield* Effect.either(
                    saveGame(options.appID, appInfo)
                  );
                  if (saved._tag === 'Left') {
                    if (committed) yield* rollback;
                    return yield* Effect.fail(saved.left);
                  }
                }
              } else if (!removed.removed) {
                return yield* Effect.fail(
                  new SteamShortcutNotFoundError({
                    message: `Could not find the Steam shortcut for ${appInfo.name}`,
                    gameId: options.appID,
                  })
                );
              }
              return removed.appId;
            })
        );
        const committed = yield* runWithSteamLifecycle({
          allowSteamShutdown: options.allowSteamShutdown ?? false,
          status: steamProcess.status(installation),
          shutdownAndWait: steamProcess.shutdownAndWait(installation),
          startAndWait: steamProcess.startAndWait(installation),
          operation: mutation,
        });
        return {
          status: 'success' as const,
          steamAppId: committed.value,
          installation,
          warning: committed.restartWarning,
        };
      });

    const add = (options: SteamMutationOptions) =>
      steamMutationLock.withPermits(1)(addUnlocked(options));
    const remove = (options: SteamMutationOptions) =>
      steamMutationLock.withPermits(1)(removeUnlocked(options));

    return { lookup, add, remove };
  })
);

// ---- operations every host shares --------------------------------------------

export type SteamOperationResult =
  | SteamMutationResult
  | { status: 'cancelled'; message: string };

const SteamLive = SteamServiceLive.pipe(
  Layer.provide(Layer.merge(SteamRepositoryLive(), SteamProcessLive))
);

type SteamContext = Library | Settings | Prompts | Events;

export const findSteamShortcutForGame = (
  appID: number,
  oldSteamAppId?: number
): Effect.Effect<
  SteamShortcutLookup | undefined,
  SteamServiceError,
  Library | Settings
> =>
  Effect.flatMap(SteamService, (steam) =>
    steam.lookup(appID, oldSteamAppId)
  ).pipe(
    Effect.provide(SteamLive),
    Effect.catchTags({
      SteamNotFoundError: () => Effect.succeed(undefined),
      SteamUserNotFoundError: () => Effect.succeed(undefined),
      SteamShortcutNotFoundError: () => Effect.succeed(undefined),
    })
  );

export const findSteamAppIdForGame = (appID: number, oldSteamAppId?: number) =>
  findSteamShortcutForGame(appID, oldSteamAppId).pipe(
    Effect.map((shortcut) => shortcut?.appId)
  );

/** Asks every client (first answer wins) whether Steam may close briefly. */
const confirmSteamClose = (
  operation: 'add' | 'remove'
): Effect.Effect<boolean, never, Prompts> =>
  Effect.flatMap(Prompts, (prompts) =>
    prompts.ask({
      _tag: 'Confirm',
      title: 'Steam must close briefly',
      message: `Steam is running and must close before OpenGameInstaller can ${operation} this shortcut safely.`,
      detail:
        'OpenGameInstaller will wait for Steam to exit, update shortcuts.vdf, and restart Steam automatically.',
      confirmLabel: 'Close Steam and Continue',
      cancelLabel: 'Cancel',
    })
  ).pipe(Effect.map((answer) => answer._tag === 'Confirm' && answer.confirmed));

/** Adds or removes a shortcut, asking to close Steam when it is running. */
export const runSteamMutation = (
  operation: 'add' | 'remove',
  options: SteamMutationOptions
): Effect.Effect<SteamOperationResult, SteamServiceError, SteamContext> =>
  Effect.gen(function* () {
    const service = yield* SteamService;
    const initial = yield* Effect.either(service[operation](options));
    if (initial._tag === 'Right') return initial.right;
    if (!(initial.left instanceof SteamRunningError))
      return yield* Effect.fail(initial.left);
    if (!(yield* confirmSteamClose(operation)))
      return {
        status: 'cancelled' as const,
        message: 'Steam shortcut update cancelled; no files were changed.',
      };
    return yield* service[operation]({ ...options, allowSteamShutdown: true });
  }).pipe(Effect.provide(SteamLive));

const notify = (
  level: 'info' | 'warning' | 'error',
  message: string
): Effect.Effect<void, never, Events> =>
  Effect.flatMap(Events, (events) =>
    events.publish({
      _tag: 'Notification',
      id: Math.random().toString(36).slice(2, 9),
      level,
      message,
    })
  );

/** On a Steam Deck, new games get a Steam shortcut right away. */
export const addDeckGameToSteam = (
  appID: number
): Effect.Effect<void, never, SteamContext> => {
  if (
    process.platform !== 'linux' ||
    getCurrentUsername()?.toLowerCase() !== 'deck'
  )
    return Effect.void;
  return runSteamMutation('add', { appID }).pipe(
    Effect.flatMap((result) =>
      result.status === 'cancelled'
        ? notify(
            'info',
            'Steam shortcut setup was cancelled. Add the game to Steam later from its configuration page.'
          )
        : result.warning
          ? notify('warning', result.warning)
          : Effect.void
    ),
    Effect.catchAll(() =>
      notify(
        'error',
        'Failed to add the game to Steam. Try again from its configuration page.'
      )
    )
  );
};
