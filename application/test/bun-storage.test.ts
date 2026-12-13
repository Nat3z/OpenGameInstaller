import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LibraryInfo } from '@ogi-sdk/connect';
import {
  type DownloadRecord,
  DownloadStore,
  LibraryStore,
} from '@ogi-sdk/core';
import { Effect } from 'effect';
import { Database, Settings, storage } from '../src/bun/storage';

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'ogi-storage-'));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const game = (appID: number): LibraryInfo => ({
  appID,
  name: `Game ${appID}`,
  version: '1',
  cwd: join(directory, 'games', String(appID)),
  launchExecutable: 'game',
  capsuleImage: '',
  coverImage: '',
  storefront: 'test',
  addonsource: 'addon',
});

test('profile installs and launch order survive a fresh scan, external roots follow the selection', async () => {
  const owned = game(2);
  const external = { ...game(3), cwd: join(directory, 'external') };
  mkdirSync(owned.cwd, { recursive: true });
  await Effect.runPromise(
    Effect.gen(function* () {
      const library = yield* LibraryStore;
      expect(yield* library.get(3)).toEqual(external);
      yield* library.save(game(1));
      yield* library.save({ ...owned, version: '2' });
      yield* library.markLaunched(2);
      yield* library.stageRemoval(1);
      yield* (yield* Database).addonConfig.set('addon', { locale: 'en' });
    }).pipe(Effect.provide(storage(directory, [external])))
  );

  await Effect.runPromise(
    Effect.gen(function* () {
      const library = yield* LibraryStore;
      expect(yield* library.list).toEqual([
        { ...owned, version: '2' },
        game(1),
      ]);
      expect(yield* (yield* Database).addonConfig.get('addon')).toEqual({
        locale: 'en',
      });
      expect(yield* (yield* Settings).get).toMatchObject({
        fileDownloadLocation: join(directory, 'games'),
        torrentClient: 'disable',
      });
    }).pipe(Effect.provide(storage(directory, [owned])))
  );
  expect(existsSync(join(directory, 'ogi.sqlite'))).toBe(false);
});

test('a failed setup restores its exact checkpoint until the pipeline clears it', async () => {
  const record: DownloadRecord = {
    id: 'job',
    appID: 2,
    request: {
      name: 'Game',
      downloadType: 'direct',
      files: [{ name: 'game', downloadURL: 'http://localhost/game' }],
      addonSource: 'addon',
      storefront: 'test',
    },
    path: game(2).cwd,
    files: [{ path: join(game(2).cwd, 'game'), link: 'http://localhost/game' }],
    step: 'setup',
    retryCount: 1,
    updatedAt: Date.now(),
    error: 'addon offline',
  };
  await Effect.runPromise(
    Effect.flatMap(DownloadStore, (store) => store.save(record)).pipe(
      Effect.provide(storage(directory, []))
    )
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* DownloadStore;
      expect(yield* store.list).toEqual([record]);
      yield* store.remove(record.id);
    }).pipe(Effect.provide(storage(directory, [])))
  );
  const remaining = await Effect.runPromise(
    Effect.flatMap(DownloadStore, (store) => store.list).pipe(
      Effect.provide(storage(directory, []))
    )
  );
  expect(remaining).toEqual([]);
});
