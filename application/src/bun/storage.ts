import { Database as Sqlite } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { LibraryInfo } from '@ogi-sdk/connect';
import {
  DownloadStore,
  findManifests,
  isUnsafeDownloadLocation,
  LibraryStore,
  relocateGame,
} from '@ogi-sdk/core';
import { DatabaseError, DownloadError } from '@ogi-sdk/errors';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { Effect, Layer } from 'effect';
import { AppDatabase } from '../lib/database/database.js';
import { DATABASE_FILENAME, prepareProfile } from '../lib/database/profile.js';
import { Database, makeDatabase } from '../lib/database-service.js';
import {
  toDownloadRecords,
  toPersistedDownload,
} from '../lib/download-state.js';
import { Settings, SettingsLive } from '../lib/settings-service.js';

export { Database, Settings };

/**
 * The drizzle migrations: OGI_MIGRATIONS, else the app's own folder, else
 * the copy a compiled host embeds beside its entry (`build-host.ts`).
 */
const migrationsFolder = (): string => {
  if (process.env.OGI_MIGRATIONS) return process.env.OGI_MIGRATIONS;
  const source = join(import.meta.dir, '../../drizzle');
  return existsSync(source) ? source : join(import.meta.dir, 'drizzle');
};

const downloadStore = Layer.effect(
  DownloadStore,
  Effect.map(Database, ({ downloads, failedSetups, settings }) => ({
    // A failed read must stop startup, otherwise the pipeline might start a
    // second job for a game. Rows from before the pipeline are converted.
    list: Effect.all([downloads.list, failedSetups.list]).pipe(
      Effect.orDie,
      Effect.map(([rows, failed]) =>
        toDownloadRecords(rows, failed, (folder) =>
          existsSync(join(folder, 'old_files'))
        )
      )
    ),
    save: (record) =>
      settings.get.pipe(
        Effect.flatMap(({ fileDownloadLocation }) =>
          downloads.save(toPersistedDownload(record), fileDownloadLocation)
        ),
        Effect.mapError(
          (cause) =>
            new DownloadError({
              message: cause.message,
              downloadId: record.id,
              cause,
            })
        )
      ),
    remove: (id) =>
      Effect.all([downloads.delete(id), failedSetups.delete(id)]).pipe(
        Effect.orDie,
        Effect.asVoid
      ),
  }))
);

/**
 * One manifest per app ID. A copied game folder repeats its ID: the library's
 * current folder wins, otherwise the first one found. Never fatal, since the
 * host would only restart into the same folders.
 */
const uniqueGames = (
  db: AppDatabase,
  games: readonly LibraryInfo[]
): Effect.Effect<LibraryInfo[]> =>
  Effect.gen(function* () {
    const byId = new Map<number, LibraryInfo>();
    for (const game of games) {
      const kept = byId.get(game.appID);
      if (!kept) {
        byId.set(game.appID, game);
        continue;
      }
      if (db.getGame(game.appID)?.cwd === game.cwd) byId.set(game.appID, game);
      yield* Effect.logWarning(
        `App ${game.appID} has manifests in both ${kept.cwd} and ${game.cwd}; using ${byId.get(game.appID)?.cwd}`
      );
    }
    return [...byId.values()];
  });

const importManifests = (db: AppDatabase, games: readonly LibraryInfo[]) => {
  // The library is shared with the desktop app, so scans only add games.
  // A delayed manifest write must not undo an install or update; a moved
  // installation can still be rediscovered if its old folder disappeared,
  // keeping its machine-specific setup (prefix, Steam shortcut).
  for (const game of games) {
    const current = db.getGame(game.appID);
    if (current && (current.cwd === game.cwd || existsSync(current.cwd)))
      continue;
    db.saveGame(current ? relocateGame(current, game.cwd) : game);
  }
};

/**
 * Where host steps may write: the download location, the locations persisted
 * records started under, and their folders. Locations covering home or the
 * profile are dropped however they were stored.
 */
export const downloadRoots = (dataDir: string) =>
  Effect.gen(function* () {
    const db = yield* Database;
    const { fileDownloadLocation } = yield* db.settings.get;
    const [stored, rows, failed] = yield* Effect.all([
      db.downloadRoots.list,
      db.downloads.list,
      db.failedSetups.list,
    ]);
    return [
      ...new Set([
        fileDownloadLocation,
        ...stored,
        ...rows.map((row) => row.downloadInfo.downloadPath),
        ...failed.map((setup) => setup.downloadInfo.downloadPath),
      ]),
    ].filter(
      (root) => root.trim() !== '' && !isUnsafeDownloadLocation(root, dataDir)
    );
  });

/**
 * The desktop profile's ogi.sqlite, opened and migrated the same way Electron
 * does. Games found under the download location and `roots` join the library.
 */
export const storage = (
  directory: string,
  roots: readonly string[] = []
): Layer.Layer<
  Database | Settings | LibraryStore | DownloadStore,
  DatabaseError
> => {
  const filename = join(directory, DATABASE_FILENAME);
  const onError = (cause: unknown) =>
    new DatabaseError({
      message: `Could not open ${filename}: ${String(cause)}`,
      operation: 'storage.open',
      cause,
    });
  const database = Layer.scoped(
    Database,
    Effect.gen(function* () {
      const client = yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            mkdirSync(directory, { recursive: true, mode: 0o700 });
            const client = new Sqlite(filename);
            // It holds debrid keys and the qBittorrent password. SQLite gives
            // its WAL files the database's mode, so set before they exist.
            for (const file of [filename, `${filename}-wal`, `${filename}-shm`])
              if (existsSync(file)) chmodSync(file, 0o600);
            return client;
          },
          catch: onError,
        }),
        (client) => Effect.sync(() => client.close())
      );
      const db = yield* Effect.try({
        try: () => {
          client.exec(
            'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000'
          );
          const db = new AppDatabase(drizzle(client), migrationsFolder());
          prepareProfile(directory, db);
          return db;
        },
        catch: onError,
      });
      const found = yield* findManifests([
        db.getSettings().fileDownloadLocation,
        ...roots,
      ]);
      const games = yield* uniqueGames(
        db,
        found.map(({ game }) => game)
      );
      yield* Effect.try({
        try: () => db.transaction(() => importManifests(db, games)),
        catch: onError,
      });
      return makeDatabase(() => db);
    })
  );
  return Layer.mergeAll(
    Layer.effect(
      LibraryStore,
      Effect.map(Database, (database) => database.library)
    ),
    downloadStore,
    SettingsLive
  ).pipe(Layer.provideMerge(database));
};
