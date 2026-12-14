import { Database as Sqlite } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { LibraryInfo } from '@ogi-sdk/connect';
import { DownloadStore, findManifests, LibraryStore } from '@ogi-sdk/core';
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

const downloadStore = Layer.effect(
  DownloadStore,
  Effect.map(Database, ({ downloads, failedSetups, settings }) => ({
    // A failed read must stop startup, otherwise the pipeline might start a
    // second job for a game. Rows from before the pipeline are converted.
    list: Effect.all([downloads.list, failedSetups.list]).pipe(
      Effect.orDie,
      Effect.map(([rows, failed]) => toDownloadRecords(rows, failed))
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

const importManifests = (db: AppDatabase, games: readonly LibraryInfo[]) => {
  // The library is shared with the desktop app, so scans only add games.
  // A delayed manifest write must not undo an install or update; a moved
  // installation can still be rediscovered if its old folder disappeared.
  for (const game of games) {
    const current = db.getGame(game.appID);
    if (current && (current.cwd === game.cwd || existsSync(current.cwd)))
      continue;
    db.saveGame(game);
  }
};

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
          const db = new AppDatabase(
            drizzle(client),
            process.env.OGI_MIGRATIONS ?? join(import.meta.dir, '../../drizzle')
          );
          prepareProfile(directory, db);
          return db;
        },
        catch: onError,
      });
      const found = yield* findManifests([
        db.getSettings().fileDownloadLocation,
        ...roots,
      ]);
      const games = found.map(({ game }) => game);
      if (new Set(games.map((game) => game.appID)).size !== games.length)
        return yield* onError(
          'Duplicate app IDs in game folders. Select a single installation of each game.'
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
