import { Database as Sqlite } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DownloadStore, LibraryStore, writeManifests } from '@ogi-sdk/core';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { Effect } from 'effect';
import { AppDatabase } from '../lib/database/database.js';
import { prepareProfile } from '../lib/database/profile.js';
import { Settings, storage } from './storage';

const migrations = join(import.meta.dir, '../../drizzle');
let scratch: string;
afterEach(() => rmSync(scratch, { recursive: true, force: true }));

test('opens the desktop profile without rewriting it', async () => {
  scratch = mkdtempSync(join(tmpdir(), 'ogi-profile-'));
  const directory = join(scratch, 'profile');
  const downloads = join(scratch, 'games');
  mkdirSync(directory);
  mkdirSync(downloads);
  const settings = {
    fileDownloadLocation: downloads,
    torrentClient: 'real-debrid',
    debridApiKey: 'rd-key',
    torboxApiKey: 'tb-key',
  } as const;
  const game = {
    appID: 7,
    name: 'Sample',
    version: '1.0.0',
    cwd: '/elsewhere/sample',
    launchExecutable: 'game.exe',
    capsuleImage: '',
    coverImage: '',
    storefront: 'steam',
    addonsource: 'test',
  };

  // What Electron leaves behind: a migrated ogi.sqlite with user state.
  const desktop = new Sqlite(join(directory, 'ogi.sqlite'));
  const seeded = new AppDatabase(drizzle(desktop), migrations);
  prepareProfile(directory, seeded);
  seeded.updateSettings(settings);
  seeded.saveGame(game);
  const before = seeded.getSettings();
  desktop.close();

  const [read, games] = await Effect.runPromise(
    Effect.gen(function* () {
      const read = yield* (yield* Settings).get;
      const games = yield* (yield* LibraryStore).list;
      return [read, games] as const;
    }).pipe(Effect.provide(storage(directory)), Effect.scoped)
  );
  expect(read).toEqual(before);
  expect(read).toMatchObject(settings);
  expect(games).toEqual([expect.objectContaining(game)]);

  const after = new Sqlite(join(directory, 'ogi.sqlite'));
  const reopened = new AppDatabase(drizzle(after), migrations);
  expect(reopened.getSettings()).toEqual(before);
  expect(reopened.listGames()).toEqual(games);
  after.close();
});

test('startup only adds to the library and never touches game folders', async () => {
  scratch = mkdtempSync(join(tmpdir(), 'ogi-profile-'));
  const directory = join(scratch, 'profile');
  const downloads = join(scratch, 'games');
  const installed = join(downloads, 'Installed');
  mkdirSync(directory);
  mkdirSync(installed, { recursive: true });
  writeFileSync(join(installed, 'game.exe'), 'x');
  const game = (appID: number, cwd: string) => ({
    appID,
    name: `Game ${appID}`,
    version: '1.0.0',
    cwd,
    launchExecutable: 'game.exe',
    capsuleImage: '',
    coverImage: '',
    storefront: 'steam',
    addonsource: 'test',
  });
  const desktop = new Sqlite(join(directory, 'ogi.sqlite'));
  const seeded = new AppDatabase(drizzle(desktop), migrations);
  prepareProfile(directory, seeded);
  seeded.updateSettings({ fileDownloadLocation: downloads });
  // One game on disk, one whose folder is gone (an unplugged drive).
  seeded.saveGame(game(1, installed));
  seeded.saveGame(game(2, join(scratch, 'unplugged', 'Missing')));
  // A crash mid-removal leaves the row staged; it must come back.
  seeded.saveGame(game(3, installed));
  seeded.stageGameRemoval(3);
  desktop.close();
  // A manifest for a game the library doesn't know yet.
  const found = join(downloads, 'Found');
  mkdirSync(found);
  await Effect.runPromise(writeManifests(Effect.succeed([game(4, found)])));

  // Twice, like a restart after a kill.
  for (let run = 0; run < 2; run++) {
    const games = await Effect.runPromise(
      Effect.flatMap(LibraryStore, (library) => library.list).pipe(
        Effect.provide(storage(directory)),
        Effect.scoped
      )
    );
    expect(games.map((g) => g.appID).sort()).toEqual([1, 2, 3, 4]);
  }
  expect(readdirSync(downloads).sort()).toEqual(['Found', 'Installed']);
  expect(readdirSync(installed)).toContain('game.exe');
});

const legacyInfo = (id: string, downloadPath: string) => ({
  id,
  appID: 9,
  name: 'Legacy',
  status: 'paused' as const,
  progress: 40,
  downloadType: 'direct' as const,
  downloadPath,
  files: [{ name: 'game.zip', downloadURL: 'https://example.com/game.zip' }],
  downloadSpeed: 0,
  downloadSize: 0,
  addonSource: 'test',
  capsuleImage: '',
  coverImage: '',
  storefront: 'steam',
});

test('downloads and failed setups from before the pipeline are restored', async () => {
  scratch = mkdtempSync(join(tmpdir(), 'ogi-profile-'));
  const directory = join(scratch, 'profile');
  const downloads = join(scratch, 'games');
  mkdirSync(directory);
  mkdirSync(downloads);
  const desktop = new Sqlite(join(directory, 'ogi.sqlite'));
  const seeded = new AppDatabase(drizzle(desktop), migrations);
  prepareProfile(directory, seeded);
  seeded.updateSettings({ fileDownloadLocation: downloads });
  const path = join(downloads, 'Legacy');
  seeded.saveDownload(
    { id: 'paused', updatedAt: 1, downloadInfo: legacyInfo('paused', path) },
    downloads
  );
  seeded.saveFailedSetup(
    {
      id: 'failed',
      timestamp: 2,
      retryCount: 1,
      downloadInfo: legacyInfo('failed', path),
      setupData: { path } as never,
      error: 'boom',
      should: 'call-unzip',
    },
    downloads
  );
  desktop.close();

  const records = await Effect.runPromise(
    Effect.flatMap(DownloadStore, (store) => store.list).pipe(
      Effect.provide(storage(directory)),
      Effect.scoped
    )
  );
  expect(records).toEqual([
    expect.objectContaining({ id: 'paused', step: 'download', path }),
    expect.objectContaining({
      id: 'failed',
      step: 'extract-zip',
      error: 'boom',
      retryCount: 1,
    }),
  ]);
});

test('a copied game folder does not stop startup', async () => {
  scratch = mkdtempSync(join(tmpdir(), 'ogi-profile-'));
  const downloads = join(scratch, 'games');
  const folders = [join(downloads, 'A'), join(downloads, 'B')];
  const game = (cwd: string) => ({
    appID: 5,
    name: 'Copied',
    version: '1.0.0',
    cwd,
    launchExecutable: 'game.exe',
    capsuleImage: '',
    coverImage: '',
    storefront: 'steam',
    addonsource: 'test',
  });
  for (const cwd of folders) {
    mkdirSync(cwd, { recursive: true });
    await Effect.runPromise(writeManifests(Effect.succeed([game(cwd)])));
  }

  // Whichever folder the library already points at wins, whatever the scan order.
  for (const current of folders) {
    const directory = join(scratch, `profile-${current.slice(-1)}`);
    mkdirSync(directory);
    const desktop = new Sqlite(join(directory, 'ogi.sqlite'));
    const seeded = new AppDatabase(drizzle(desktop), migrations);
    prepareProfile(directory, seeded);
    seeded.updateSettings({ fileDownloadLocation: downloads });
    seeded.saveGame(game(current));
    desktop.close();

    const games = await Effect.runPromise(
      Effect.flatMap(LibraryStore, (library) => library.list).pipe(
        Effect.provide(storage(directory)),
        Effect.scoped
      )
    );
    expect(games).toEqual([
      expect.objectContaining({ appID: 5, cwd: current }),
    ]);
  }
});
