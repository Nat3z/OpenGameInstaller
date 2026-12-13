import { Database as Sqlite } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { LibraryInfo } from '@ogi-sdk/connect';
import { DownloadStore, LibraryStore } from '@ogi-sdk/core';
import { DatabaseError, DownloadError } from '@ogi-sdk/errors';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { Effect, Layer } from 'effect';
import { AppDatabase } from '../electron/database/database.js';
import { Database, makeDatabase } from '../lib/database-service.js';
import { toPersistedDownload } from '../lib/download-state.js';
import { Settings, SettingsLive } from '../lib/settings-service.js';

export { Database, Settings };

const downloadStore = Layer.effect(
  DownloadStore,
  Effect.map(Database, ({ downloads, settings }) => ({
    // The Bun profile has only pipeline records. A failed read must stop
    // startup, otherwise the pipeline might start a second job for a game.
    list: downloads.list.pipe(
      Effect.orDie,
      Effect.map((rows) =>
        rows.map(({ downloadInfo, id }) => {
          if (!downloadInfo.pipeline)
            throw new Error(`Missing pipeline record for ${id}`);
          return downloadInfo.pipeline;
        })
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
    remove: (id) => downloads.delete(id).pipe(Effect.orDie),
  }))
);

const importManifests = (
  db: AppDatabase,
  root: string,
  games: readonly LibraryInfo[]
): void => {
  // Only games in this profile are installed here. Other roots are a
  // per-run selection, refreshed on each scan without touching their files.
  const owned = (game: LibraryInfo) => {
    const path = resolve(game.cwd);
    return path === root || path.startsWith(root + sep);
  };
  const scanned = new Set(games.map((game) => game.appID));
  for (const game of db.listGames()) {
    if (!owned(game) && !scanned.has(game.appID))
      db.stageGameRemoval(game.appID).commit();
  }
  for (const game of games) {
    const current = db.getGame(game.appID);
    // A delayed manifest write must not undo an install or update. A moved
    // installation can still be rediscovered if its old folder disappeared.
    if (
      current &&
      owned(current) &&
      (current.cwd === game.cwd || existsSync(current.cwd))
    )
      continue;
    db.saveGame(game);
  }
};

/** The desktop schema and services, with a private Bun SQLite connection. */
export const storage = (
  directory: string,
  games: readonly LibraryInfo[]
): Layer.Layer<
  Database | Settings | LibraryStore | DownloadStore,
  DatabaseError
> => {
  const filename = join(directory, 'host.sqlite');
  const root = resolve(directory, 'games');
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
            mkdirSync(root, { recursive: true, mode: 0o700 });
            return new Sqlite(filename);
          },
          catch: onError,
        }),
        (client) => Effect.sync(() => client.close())
      );
      return yield* Effect.try({
        try: () => {
          chmodSync(filename, 0o600);
          client.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000');
          const db = new AppDatabase(
            drizzle(client),
            join(import.meta.dir, '../../drizzle')
          );
          db.transaction(() => {
            const settings = db.getSettings();
            if (settings.fileDownloadLocation !== root)
              db.updateSettings({
                fileDownloadLocation: root,
                ...(settings.fileDownloadLocation === './downloads' && {
                  torrentClient: 'disable',
                }),
              });
            importManifests(db, root, games);
          });
          return makeDatabase(() => db);
        },
        catch: onError,
      });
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
