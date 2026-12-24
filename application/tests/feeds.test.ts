import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { LibraryChange } from '@ogi-sdk/protocol';
import { writable } from 'svelte/store';

type LibraryEvent =
  | { _tag: 'Snapshot' }
  | { _tag: 'Update'; value: LibraryChange };

const GAME: number = 7;
const libraryWatch = Symbol('library.watch');
let host: string = '';
let running: number[] = [];
let sessions: number[] = [];
let onLibrary: (event: LibraryEvent) => void = () => {};

mock.module('../src/frontend/lib/core/ogi', () => ({
  hostToken: (): string => host,
  keepWatching: (
    watch: unknown,
    onEvent: (event: LibraryEvent) => void
  ): void => {
    if (watch === libraryWatch) onLibrary = onEvent;
  },
  ogi: {
    library: {
      watch: libraryWatch,
      running: async (): Promise<number[]> => running,
      sessions: async (): Promise<number[]> => sessions,
    },
    events: {},
    prompts: {},
    connection: { subscribe: (): void => {} },
  },
}));
mock.module('../src/frontend/store.svelte', () => ({
  addonUpdates: writable<string[]>([]),
  gamesLaunched: writable<Record<string, string>>({}),
}));

const originalDocument = globalThis.document;
const target = new EventTarget();
globalThis.document = target as Document;
afterAll(() => {
  globalThis.document = originalDocument;
});

const seen: string[] = [];
for (const name of ['game:exit', 'game:session-ended'])
  target.addEventListener(name, (event) => {
    seen.push(`${name} ${(event as CustomEvent<{ id: number }>).detail.id}`);
  });

const { watchHostFeeds } = await import('../src/frontend/lib/core/feeds');
watchHostFeeds();

/** A (re)connect to `token`'s host, returning the events it caused. */
const connect = async (
  token: string,
  state: { running: number[]; sessions: number[] }
): Promise<string[]> => {
  host = token;
  ({ running, sessions } = state);
  seen.length = 0;
  onLibrary({ _tag: 'Snapshot' });
  await Bun.sleep(0);
  return [...seen];
};

const live = { running: [GAME], sessions: [GAME] };
const hooksOnly = { running: [], sessions: [GAME] };
const gone = { running: [], sessions: [] };
const over: string[] = [`game:exit ${GAME}`, `game:session-ended ${GAME}`];

describe('a game seen running, after a reconnect', () => {
  beforeEach(async () => {
    await connect('old', gone);
    onLibrary({
      _tag: 'Update',
      value: { _tag: 'Launched', appID: GAME, managed: true },
    });
    await connect('old', live);
  });

  test('restarted host: a game still running keeps its session', async () => {
    expect(await connect('new', live)).toEqual([]);
    // Still tracked: its end, lost in a later drop, is caught up on.
    expect(await connect('new', gone)).toEqual(over);
  });

  test('restarted host: a game gone since ends its session', async () => {
    expect(await connect('new', gone)).toEqual(over);
  });

  test('restarted host: recovered post hooks alone end it', async () => {
    expect(await connect('new', hooksOnly)).toEqual(over);
  });

  test('same host: a session lasts until its post hooks finish', async () => {
    expect(await connect('old', live)).toEqual([]);
    expect(await connect('old', hooksOnly)).toEqual([`game:exit ${GAME}`]);
    expect(await connect('old', gone)).toEqual([`game:session-ended ${GAME}`]);
  });
});
