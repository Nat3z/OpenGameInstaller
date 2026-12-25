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
  Events,
  EventsLive,
  GameRunner,
  Launcher,
  LaunchHooks,
  LaunchLive,
  Library,
  LibraryLive,
  PromptsLive,
} from '@ogi-sdk/core';
import { LibraryError } from '@ogi-sdk/errors';
import { Effect, Layer, Queue } from 'effect';
import { restoreRunningGames } from '../lib/umu';
import { AddonRuntime } from './addons';
import { durableHooks, recoverPostHooks } from './games-recovery';
import { storage } from './storage';

let dataDir: string;
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

/** A host's launch stack over one fake addon, whose first post hook may die. */
const host = (calls: string[], dies: boolean) => {
  const addon = { addonInfo: { id: 'saves' }, eventsAvailable: ['launch-app'] };
  let up = true;
  const runtime = Layer.succeed(AddonRuntime, {
    server: {
      getConnections: () => new Set(up ? [addon] : []),
      getClient: () => (up ? addon : undefined),
    },
  } as unknown as AddonRuntime['Type']);
  const hooks = Layer.succeed(LaunchHooks, {
    run: (_, stage) =>
      Effect.suspend(() => {
        calls.push(stage);
        // Down after its first post hook began, back for the next one.
        up = !(dies && calls.filter((call) => call === 'post').length === 1);
        return up
          ? Effect.sleep('50 millis')
          : Effect.fail(new LibraryError({ message: 'Websocket closed' }));
      }),
  });
  const runner = Layer.succeed(GameRunner, {
    start: () => Effect.sync(() => calls.push('start')),
  });
  return recoverPostHooks(dataDir).pipe(
    Layer.provideMerge(
      Layer.scopedDiscard(restoreRunningGames(dataDir)).pipe(
        Layer.provideMerge(LaunchLive.pipe(Layer.provide(runner)))
      )
    ),
    Layer.provideMerge(
      durableHooks(dataDir).pipe(Layer.provide(Layer.merge(hooks, runtime)))
    ),
    Layer.provideMerge(LibraryLive),
    Layer.provideMerge(
      Layer.mergeAll(storage(dataDir), EventsLive, PromptsLive)
    )
  );
};

for (const dies of [false, true])
  test(`post hooks a dead host owed run before a relaunch${dies ? ', again when their addon dies' : ''}`, async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'ogi-owed-'));
    const games = join(dataDir, 'logs', 'games');
    mkdirSync(games, { recursive: true });
    await Effect.runPromise(
      Effect.flatMap(Library, (library) =>
        library.save({
          appID: 7,
          name: 'Game',
          version: '1',
          cwd: join(dataDir, 'missing'),
          launchExecutable: 'game',
          capsuleImage: '',
          coverImage: '',
          storefront: 'steam',
          addonsource: 'test',
        })
      ).pipe(
        Effect.provide(LibraryLive.pipe(Layer.provide(storage(dataDir)))),
        Effect.scoped
      )
    );
    // What the dead host left: the record of a game that has exited since.
    writeFileSync(join(games, '7.pid'), JSON.stringify({ pid: 2 ** 30 }));

    const calls: string[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* (yield* Events).subscribe;
        const launcher = yield* Launcher;
        yield* launcher.launch(7);
        // A session ending would close the shortcut window launching it.
        expect(yield* Queue.size(events)).toBe(0);
      }).pipe(Effect.provide(host(calls, dies)), Effect.scoped)
    );
    expect(calls).toEqual(['post', ...(dies ? ['post'] : []), 'pre', 'start']);
    expect(existsSync(join(games, '7.hooks'))).toBe(false);
  });
