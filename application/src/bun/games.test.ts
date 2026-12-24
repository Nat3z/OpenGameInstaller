import { afterEach, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EventsLive,
  Games,
  Library,
  LibraryLive,
  PromptsLive,
} from '@ogi-sdk/core';
import { Effect, Layer } from 'effect';
import { restoreRunningGames } from '../lib/umu';
import { games } from './games';
import { storage } from './storage';

let scratch: string;
let game: ReturnType<typeof Bun.spawn> | undefined;
afterEach(() => {
  game?.kill();
  rmSync(scratch, { recursive: true, force: true });
});

test('a game a crashed host left running is restored and never deleted under', async () => {
  scratch = mkdtempSync(join(tmpdir(), 'ogi-running-'));
  const dataDir = join(scratch, 'profile');
  const cwd = join(scratch, 'Game');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(dataDir, 'logs', 'games'), { recursive: true });
  // What the crashed host left: the game still running, and its record.
  game = Bun.spawn(['sleep', '30']);
  const record = join(dataDir, 'logs', 'games', '7.pid');
  writeFileSync(record, JSON.stringify({ pid: game.pid }));

  const base = LibraryLive.pipe(
    Layer.provideMerge(
      Layer.mergeAll(storage(dataDir), EventsLive, PromptsLive)
    )
  );
  const save = Effect.flatMap(Library, (library) =>
    library.save({
      appID: 7,
      name: 'Game',
      version: '1',
      cwd,
      launchExecutable: 'game',
      capsuleImage: '',
      coverImage: '',
      storefront: 'steam',
      addonsource: 'test',
    })
  );

  // Even before it is restored, removing it keeps its folder.
  const refused = await Effect.runPromise(
    Effect.gen(function* () {
      yield* save;
      return yield* Effect.flip(
        (yield* Games).remove({ appID: 7, onlyIfMissing: false })
      );
    }).pipe(
      Effect.provide(games(dataDir).pipe(Layer.provideMerge(base))),
      Effect.scoped
    )
  );
  expect(String(refused)).toContain('still running');
  expect(existsSync(cwd)).toBe(true);

  await Effect.runPromise(
    Effect.gen(function* () {
      const library = yield* Library;
      yield* restoreRunningGames(dataDir);
      expect(yield* library.isRunning(7)).toBe(true);
      game?.kill();
      yield* Effect.sleep('2500 millis');
      expect(yield* library.isRunning(7)).toBe(false);
    }).pipe(Effect.provide(base), Effect.scoped)
  );
  expect(existsSync(record)).toBe(false);
  expect(existsSync(join(dataDir, 'logs', 'games', '7.hooks'))).toBe(true);
}, 15_000);
