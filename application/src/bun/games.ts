import { existsSync } from 'node:fs';
import { access, lstat, readdir, rename, rm, rmdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { LibraryInfo } from '@ogi-sdk/connect';
import {
  appMetadataSubtrees,
  Events,
  filesystemRoot,
  findManifests,
  Games,
  isUnsafeDownloadLocation,
  Library,
  normalizeDeletePath,
  Prompts,
  planGameFileDeletion,
  readManifest,
  relocateGame,
  removeManifest,
  systemSubtrees,
  writeManifests,
} from '@ogi-sdk/core';
import { formatError, LibraryError } from '@ogi-sdk/errors';
import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import type { FoundGame, GameRemoval } from '@ogi-sdk/protocol';
import { Effect, Layer, PubSub, Stream } from 'effect';
import { getCompatDataDir, getCurrentUsername } from '../lib/platform';
import { Settings } from '../lib/settings-service';
import {
  addDeckGameToSteam,
  findSteamAppIdForGame,
  runSteamMutation,
  type SteamOperationResult,
} from '../lib/steam-service';
import {
  ensureUmu,
  hasRunningRecord,
  installRedistributables,
  isLinux,
  migrateToUmu,
  notify,
  withUmuConfig,
} from '../lib/umu';
import { withinShutdown } from './shutdown';
import { Database } from './storage';

const logger = createLogger(LOGGER_PREFIXES.core);

const fail = (message: string, gameId?: number) =>
  new LibraryError({ message, gameId });

const asLibraryError =
  (gameId?: number) =>
  (error: { readonly message: string }): LibraryError =>
    error instanceof LibraryError ? error : fail(error.message, gameId);

// Only a definitely absent path counts as missing; permission errors, or a
// drive that doesn't answer within a few seconds, leave the game alone.
const isMissing = (path: string): Effect.Effect<boolean> =>
  Effect.promise(() =>
    access(path).then(
      () => false,
      (error: NodeJS.ErrnoException) =>
        error.code === 'ENOENT' || error.code === 'ENOTDIR'
    )
  ).pipe(
    Effect.timeoutTo({
      duration: '5 seconds',
      onTimeout: () => false,
      onSuccess: (missing) => missing,
    })
  );

/** Where swapped SD cards and drives appear (SteamOS uses both forms). */
const removableMediaRoots = (): string[] => {
  if (process.platform === 'darwin') return ['/Volumes'];
  if (process.platform !== 'linux') return [];
  const user = getCurrentUsername();
  return user ? ['/run/media', `/media/${user}`] : ['/run/media'];
};

/**
 * Every entry under `folder`, deepest folders last, without following links:
 * a link to a folder is removed as a file, never descended into.
 */
const walk = async (
  folder: string
): Promise<{ files: string[]; folders: string[] }> => {
  const files: string[] = [];
  const folders: string[] = [];
  for (const name of await readdir(folder)) {
    const path = join(folder, name);
    if ((await lstat(path)).isDirectory()) {
      const inner = await walk(path);
      files.push(...inner.files);
      folders.push(...inner.folders, path);
    } else files.push(path);
  }
  return { files, folders };
};

/** A game folder `deleteInBackground` claimed and did not finish deleting. */
const LEFTOVER_REMOVAL = /^\..+\.ogi-removing-\d+$/;

/**
 * Renames `from` aside, retrying briefly for transient holders such as a
 * virus scanner. A missing folder resolves to false right away.
 */
const moveAside = async (from: string, to: string): Promise<boolean> => {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to);
      return true;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return false;
      if (attempt === 5)
        throw new Error(
          `its folder could not be moved aside for deletion (${formatError(cause)})`
        );
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
};

/**
 * Legacy Windows games (no `umu`) move onto UMU, keeping their Wine prefix and
 * Steam compatdata, before they launch or anything Proton-related runs. A game
 * that had a Steam shortcut gets it back pointing at UMU (unless `readd` is
 * off); if that fails it stays flagged for a manual re-add.
 */
export const ensureUmuGame = (
  appID: number,
  dataDir: string,
  options: {
    oldSteamAppId?: number;
    /** Applied with the migration (an update turning the game Windows). */
    updates?: Partial<LibraryInfo>;
    readd?: boolean;
  } = {}
) =>
  Effect.gen(function* () {
    const game = yield* (yield* Library).require(appID);
    const executable =
      options.updates?.launchExecutable ?? game.launchExecutable;
    const windows =
      options.updates?.umu !== undefined ||
      executable.toLowerCase().endsWith('.exe');
    if (!isLinux() || game.umu || !windows) return game;
    const steamAppId =
      options.oldSteamAppId ?? (yield* findSteamAppIdForGame(appID));
    const migrated = yield* migrateToUmu(appID, dataDir, {
      oldSteamAppId: steamAppId,
      compatDataDir:
        steamAppId === undefined ? undefined : getCompatDataDir(steamAppId),
      updates: options.updates,
    });
    if (steamAppId === undefined || options.readd === false) return migrated;
    const readded = yield* Effect.either(
      runSteamMutation('add', { appID, oldSteamAppId: steamAppId })
    );
    if (readded._tag === 'Left')
      yield* notify(
        'warning',
        `${migrated.name} moved to UMU, but its Steam shortcut could not be updated: ${readded.left.message}`
      );
    else if (readded.right.status === 'cancelled')
      logger.sync.warn(
        `[umu] Steam shortcut re-add for ${appID} was cancelled; it stays flagged for a re-add`
      );
    return yield* (yield* Library).require(appID);
  }).pipe(Effect.mapError(asLibraryError(appID)));

/**
 * The platform half of the `library` group: UMU prefixes, Steam shortcuts,
 * redistributables, disk scans and background file deletion.
 */
export const games = (dataDir: string) =>
  Layer.scoped(
    Games,
    Effect.gen(function* () {
      const context = yield* Effect.context<
        Library | Events | Prompts | Settings | Database
      >();
      const library = yield* Library;
      const database = yield* Database;
      const run = <A, E>(
        effect: Effect.Effect<A, E, Library | Events | Prompts | Settings>
      ) => Effect.provide(effect, context);

      // ---- background removals ---------------------------------------------
      // Snapshots outlive a client so a reload can re-query them; the scope
      // waits for running deletions before the host exits, but only for what
      // is left of the stop budget (`shutdown.ts`): the shell's kill would
      // orphan the addons that stop after this. The next start finishes the
      // rest (its claimed folder is a leftover removal).
      const removals = new Map<string, GameRemoval>();
      const progress = yield* PubSub.unbounded<ReadonlyArray<GameRemoval>>();
      const running = yield* Effect.makeSemaphore(Number.MAX_SAFE_INTEGER);
      yield* Effect.addFinalizer(() =>
        withinShutdown(
          running.withPermits(Number.MAX_SAFE_INTEGER)(Effect.void)
        )
      );
      let sequence = 0;
      const publishRemovals = Effect.suspend(() =>
        PubSub.publish(progress, [...removals.values()])
      );
      const report = (removal: GameRemoval) =>
        Effect.suspend(() => {
          removals.set(removal.id, removal);
          return publishRemovals;
        });

      /** Claims the folder by renaming it, then deletes the copy with progress. */
      const deleteInBackground = (game: LibraryInfo) =>
        Effect.gen(function* () {
          const base = {
            id: `removal-${game.appID}-${++sequence}`,
            appID: game.appID,
            gameName: game.name,
          };
          const aside = join(
            dirname(game.cwd),
            `.${basename(game.cwd)}.ogi-removing-${Date.now()}`
          );
          yield* report({
            ...base,
            status: 'running',
            progress: 0,
            deleted: 0,
            total: 0,
          });
          // Claimed before returning, so a reinstall can never collide.
          const claimed = yield* Effect.either(
            Effect.tryPromise(() => moveAside(game.cwd, aside))
          );
          const deletion = Effect.gen(function* () {
            if (claimed._tag === 'Left') {
              yield* report({
                ...base,
                status: 'error',
                progress: 0,
                deleted: 0,
                total: 0,
                error: formatError(claimed.left.error),
              });
              return yield* notify(
                'error',
                `${game.name} was removed from the library, but its files could not be deleted: ${formatError(claimed.left.error)}`
              );
            }
            if (!claimed.right) {
              yield* report({
                ...base,
                status: 'completed',
                progress: 100,
                deleted: 0,
                total: 0,
              });
              return yield* notify(
                'info',
                `${game.name} was removed from the library. Install files were already gone.`
              );
            }
            let deleted = 0;
            let total = 0;
            const result = yield* Effect.either(
              Effect.tryPromise(async () => {
                // Each folder comes after its contents, so it is empty when
                // it is removed.
                const { files, folders } = await walk(aside);
                total = files.length;
                let last = 0;
                for (const file of files) {
                  await rm(file, { force: true });
                  deleted++;
                  if (Date.now() - last >= 200) {
                    last = Date.now();
                    Effect.runSync(
                      report({
                        ...base,
                        status: 'running',
                        progress: (deleted / total) * 100,
                        deleted,
                        total,
                      })
                    );
                  }
                }
                for (const directory of [...folders, aside])
                  await rmdir(directory).catch(() => undefined);
              })
            );
            if (result._tag === 'Left') {
              const error = formatError(result.left.error);
              logger.sync.error(
                `[library] Deleting ${game.appID} failed`,
                error
              );
              yield* report({
                ...base,
                status: 'error',
                progress: total ? (deleted / total) * 100 : 0,
                deleted,
                total,
                error,
              });
              return yield* notify(
                'error',
                `${game.name} was removed from the library, but its files could not be deleted: ${error}`
              );
            }
            yield* report({
              ...base,
              status: 'completed',
              progress: 100,
              deleted,
              total,
            });
            yield* notify(
              'success',
              `${game.name} removed from library and files deleted`
            );
          });
          // The permit is taken before forking, so the host's shutdown waits
          // for this deletion even if it hasn't started yet.
          yield* running.take(1);
          yield* Effect.forkDaemon(
            run(deletion).pipe(Effect.ensuring(running.release(1)))
          );
          return base.id;
        });

      // ---- shared steps ------------------------------------------------------

      const toShortcutResult = (result: SteamOperationResult) =>
        result.status === 'cancelled'
          ? ({ _tag: 'Cancelled', message: result.message } as const)
          : ({
              _tag: 'Added',
              steamAppId: result.steamAppId,
              installation: result.installation,
              warning: result.warning,
            } as const);

      // Folders handed out by the last scan; imports must name one of them.
      let lastFound = new Map<string, FoundGame>();
      let backfilled = false;

      /** Download locations, installed games' folders and removable media. */
      const searchRoots = Effect.gen(function* () {
        const { fileDownloadLocation } = yield* database.settings.get;
        const games = yield* library.list;
        return [
          fileDownloadLocation,
          ...(yield* database.downloadRoots.list),
          ...games.filter((game) => game.cwd).map((game) => dirname(game.cwd)),
        ]
          .filter(
            (root) =>
              root.trim() !== '' && !isUnsafeDownloadLocation(root, dataDir)
          )
          .concat(removableMediaRoots());
      });

      // A host killed mid-deletion leaves its claimed folder behind; nothing
      // else refers to it, so finish deleting it in the background. Unlike a
      // removal it doesn't hold up shutdown: the next start picks it up again.
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          for (const root of new Set(yield* searchRoots)) {
            const entries = yield* Effect.promise(() =>
              readdir(root, { withFileTypes: true }).catch(() => [])
            );
            for (const entry of entries)
              if (entry.isDirectory() && LEFTOVER_REMOVAL.test(entry.name))
                yield* Effect.promise(() =>
                  rm(join(root, entry.name), {
                    recursive: true,
                    force: true,
                  }).catch((error) =>
                    logger.sync.warn(
                      `[library] Could not delete ${entry.name}`,
                      error
                    )
                  )
                );
          }
        }).pipe(Effect.ignore)
      );

      return {
        add: (entry) =>
          Effect.gen(function* () {
            const info = yield* Effect.try({
              try: () => withUmuConfig(entry as LibraryInfo),
              catch: (cause) => fail(formatError(cause), entry.appID),
            });
            if (
              info.umu &&
              (yield* Effect.either(ensureUmu(dataDir)))._tag === 'Left'
            ) {
              yield* notify('error', 'Failed to install UMU');
              yield* library.save({ ...info, umu: undefined });
              return 'setup-failed' as const;
            }
            yield* library.save(info);
            // Like setup: a native Linux or macOS game has no prefix to run
            // redistributables in.
            const canInstall = info.umu || process.platform === 'win32';
            if (info.redistributables?.length && canInstall)
              return 'setup-prefix-required' as const;
            if (info.umu)
              yield* Effect.forkDaemon(run(addDeckGameToSteam(info.appID)));
            return 'setup-success' as const;
          }).pipe(run, Effect.mapError(asLibraryError(entry.appID))),

        configure: (config) =>
          Effect.gen(function* () {
            const game = yield* library.require(config.appID);
            const next: LibraryInfo = {
              ...game,
              cwd: config.cwd,
              launchExecutable: config.launchExecutable,
              launchArguments: config.launchArguments,
            };
            if (next.umu) {
              const { dllOverrides: _d, protonVersion: _p, ...umu } = next.umu;
              next.umu = {
                ...umu,
                ...(config.dllOverrides?.length && {
                  dllOverrides: [...config.dllOverrides],
                }),
                // 'umu-proton' is umu's own default, so it is stored as unset.
                ...(config.protonVersion &&
                  config.protonVersion !== 'umu-proton' && {
                    protonVersion: config.protonVersion,
                  }),
              };
            }
            yield* library.save(next);
          }).pipe(Effect.mapError(asLibraryError(config.appID))),

        // Holds the game for the whole removal, so no launch (in its hooks,
        // not yet spawned, or in its post hooks) uses files about to go.
        remove: ({ appID, onlyIfMissing }) =>
          Effect.gen(function* () {
            const token = yield* Effect.acquireRelease(
              library.reserve(appID),
              (token) =>
                token === null ? Effect.void : library.unreserve(appID, token)
            );
            if (token === null) return yield* fail('Game is in use', appID);
            // A game a previous host started may still run under its folder.
            if (hasRunningRecord(dataDir, appID))
              return yield* fail('Game is still running', appID);
            const game = yield* library.get(appID);
            if (!game) return { _tag: 'Removed' as const };
            // The folder may be back (a drive reconnected) since the client
            // saw it missing; a game with no path is never missing.
            if (onlyIfMissing && (!game.cwd || !(yield* isMissing(game.cwd))))
              return {
                _tag: 'Cancelled' as const,
                message: 'Its install folder was found again, so it was kept.',
              };

            let steamAppId =
              game.umu?.steamShortcutId ?? game.umu?.steamShortcutReaddId;
            const warnings: string[] = [];
            if (steamAppId === undefined) {
              const lookup = yield* Effect.either(findSteamAppIdForGame(appID));
              if (lookup._tag === 'Right') steamAppId = lookup.right;
              else
                warnings.push(
                  `The game was removed from the library, but its Steam shortcut could not be inspected: ${lookup.left.message}`
                );
            }
            const removal = yield* library.stageRemoval(appID);
            const staged = Effect.gen(function* () {
              if (steamAppId !== undefined) {
                const steam = yield* Effect.either(
                  runSteamMutation('remove', {
                    appID,
                    oldSteamAppId: steamAppId,
                    libraryInfo: game,
                    persistMetadata: false,
                  })
                );
                if (steam._tag === 'Left')
                  warnings.push(
                    `The game was removed from the library, but its Steam shortcut could not be removed: ${steam.left.message}`
                  );
                else if (steam.right.status === 'cancelled') {
                  removal.rollback();
                  return {
                    _tag: 'Cancelled' as const,
                    message: steam.right.message,
                  };
                }
              }
              removal.commit();
              // Missing-game cleanup drops only the entry, so a folder that
              // reappears mid-removal is never deleted.
              if (onlyIfMissing || !game.cwd)
                return {
                  _tag: 'Removed' as const,
                  warning: warnings.join(' ') || undefined,
                };

              const plan = planGameFileDeletion({
                cwd: game.cwd,
                appID,
                running: yield* library.isRunning(appID),
                otherGames: yield* library.list,
                roots: {
                  exact: [filesystemRoot(), homedir(), dataDir],
                  subtrees: [
                    ...appMetadataSubtrees(dataDir),
                    ...systemSubtrees(),
                  ],
                },
                pathExists: existsSync,
              });
              if (plan.kind === 'skip') {
                if (plan.warning) warnings.push(plan.warning);
                // The files stay, so keep them from being offered back.
                yield* removeManifest(game.cwd, appID);
                return {
                  _tag: 'Removed' as const,
                  warning: warnings.join(' '),
                };
              }
              // First, so a folder that can't be moved aside (or a host
              // killed before it is) is never imported back on startup.
              yield* removeManifest(game.cwd, appID);
              const removalId = yield* deleteInBackground(game);
              return {
                _tag: 'Removed' as const,
                warning: warnings.join(' ') || undefined,
                removalId,
              };
            });
            return yield* staged.pipe(
              Effect.onError(() =>
                Effect.sync(() => removal.rollback()).pipe(Effect.ignore)
              )
            );
          }).pipe(Effect.scoped, run, Effect.mapError(asLibraryError(appID))),

        removals: () =>
          Effect.gen(function* () {
            const updates = Stream.fromQueue(yield* PubSub.subscribe(progress));
            return { snapshot: [...removals.values()], updates };
          }),

        // Published, so every client (and its reducer) drops them too.
        clearRemovals: ({ ids }) =>
          Effect.suspend(() => {
            for (const id of ids)
              if (removals.get(id)?.status !== 'running') removals.delete(id);
            return publishRemovals;
          }).pipe(Effect.asVoid),

        missing: () =>
          library.list.pipe(
            Effect.flatMap((games) =>
              Effect.filter(
                games,
                (game) =>
                  game.cwd ? isMissing(game.cwd) : Effect.succeed(false),
                { concurrency: 'unbounded' }
              )
            ),
            Effect.mapError(asLibraryError())
          ),

        scan: ({ folder }) =>
          Effect.gen(function* () {
            // Games installed before manifests existed get theirs on first scan.
            if (!backfilled) {
              backfilled = true;
              yield* Effect.forkDaemon(writeManifests(library.list));
            }
            const roots = yield* searchRoots;
            const found = yield* findManifests(
              folder ? [...roots, folder] : roots
            );
            const games = yield* library.list;
            const results = new Map<string, FoundGame>();
            for (const { path, game } of found) {
              const existing = games.find(
                (entry) => entry.appID === game.appID
              );
              // Already installed here, or somewhere that still exists.
              if (
                existing &&
                (!existing.cwd ||
                  normalizeDeletePath(existing.cwd) ===
                    normalizeDeletePath(path) ||
                  !(yield* isMissing(existing.cwd)))
              )
                continue;
              // Copies of one game on several drives are offered once.
              if (
                [...results.values()].some((r) => r.game.appID === game.appID)
              )
                continue;
              results.set(
                normalizeDeletePath(path),
                existing
                  ? { path, game, movedFrom: existing.cwd }
                  : { path, game }
              );
            }
            lastFound = results;
            return [...results.values()];
          }).pipe(Effect.mapError(asLibraryError())),

        import: ({ paths }) =>
          Effect.gen(function* () {
            const errors: string[] = [];
            let imported = 0;
            for (const path of paths) {
              const found = lastFound.get(normalizeDeletePath(path));
              // Re-read so a folder that changed since the scan is not trusted.
              const game = found ? yield* readManifest(found.path) : null;
              if (!found || !game) {
                errors.push(`${path}: no longer contains a game`);
                continue;
              }
              if (game.appID !== found.game.appID) {
                errors.push(`${path}: the game changed since it was found`);
                continue;
              }
              const existing = yield* library.get(game.appID);
              if (existing?.cwd && !(yield* isMissing(existing.cwd))) {
                errors.push(`${game.name}: already in your library`);
                continue;
              }
              // A moved game keeps its machine-specific setup (prefix, Steam
              // shortcut); a new one starts from the manifest.
              const configured = yield* Effect.either(
                Effect.try(() =>
                  withUmuConfig(
                    existing ? relocateGame(existing, found.path) : game
                  )
                )
              );
              if (configured._tag === 'Left') {
                errors.push(
                  `${game.name}: ${formatError(configured.left.error)}`
                );
                continue;
              }
              const info = configured.right;
              const saved = yield* Effect.either(library.save(info));
              if (saved._tag === 'Left') {
                errors.push(`${info.name}: ${saved.left.message}`);
                continue;
              }
              lastFound.delete(normalizeDeletePath(path));
              imported++;
              if (!existing)
                yield* Effect.forkDaemon(run(addDeckGameToSteam(info.appID)));
            }
            return { imported, errors };
          }).pipe(Effect.mapError(asLibraryError())),

        dlls: ({ appID }) =>
          library.require(appID).pipe(
            Effect.flatMap((game) =>
              Effect.tryPromise({
                try: () => readdir(game.cwd),
                catch: (cause) => fail(formatError(cause), appID),
              })
            ),
            Effect.map((entries) =>
              entries.filter((entry) => /\.dll$/i.test(entry))
            ),
            Effect.mapError(asLibraryError(appID))
          ),

        installRedistributables: ({ appID }) =>
          Effect.gen(function* () {
            yield* ensureUmuGame(appID, dataDir);
            const result = yield* installRedistributables(appID, dataDir);
            if (result !== 'not-found')
              yield* Effect.forkDaemon(run(addDeckGameToSteam(appID)));
            return result;
          }).pipe(run, Effect.mapError(asLibraryError(appID))),

        addToSteam: ({ appID, oldSteamAppId }) =>
          Effect.gen(function* () {
            if (!isLinux())
              return yield* fail('Only available on Linux', appID);
            yield* ensureUmuGame(appID, dataDir, {
              oldSteamAppId,
              readd: false,
            });
            return toShortcutResult(
              yield* runSteamMutation('add', { appID, oldSteamAppId })
            );
          }).pipe(run, Effect.mapError(asLibraryError(appID))),

        migrateToUmu: ({ appID }) =>
          ensureUmuGame(appID, dataDir).pipe(
            run,
            Effect.asVoid,
            Effect.mapError(asLibraryError(appID))
          ),
      };
    })
  );
