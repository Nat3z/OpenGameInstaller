import { Database as Sqlite } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LibraryStore } from '@ogi-sdk/core';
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
