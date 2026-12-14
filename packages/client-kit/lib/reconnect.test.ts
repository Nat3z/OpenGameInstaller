import { afterEach, expect, test } from 'bun:test';
import type { LibraryEntry, ProtocolError } from '@ogi-sdk/protocol';
import { Effect } from 'effect';
import { OGIClient } from './client';
import type { ConnectionStatus } from './status';

// A minimal protocol server with a token that rotates on every
// restart (like the app's `client.json`), and a `launch` that never answers.

const game = (appID: number): LibraryEntry => ({
  appID,
  name: `Game ${appID}`,
  version: '1',
  cwd: '',
  launchExecutable: '',
  capsuleImage: '',
  coverImage: '',
  storefront: 'steam',
  addonsource: 'test',
});

type Ws = Bun.ServerWebSocket<{ authed: boolean }>;
const fake = {
  server: undefined as ReturnType<typeof Bun.serve> | undefined,
  port: 0,
  token: '',
  games: [game(1)],
  launches: 0,
  sockets: new Set<Ws>(),
  /** What `library.watch` subscribers get after the snapshot, if anything. */
  onSubscribe: (_ws: Ws, _id: number) => {},
};

const start = (): void => {
  fake.token = crypto.randomUUID();
  fake.server = Bun.serve<{ authed: boolean }, never>({
    port: fake.port,
    fetch: (req, srv) =>
      srv.upgrade(req, { data: { authed: false } })
        ? undefined
        : new Response('no', { status: 400 }),
    websocket: {
      open: (ws) => void fake.sockets.add(ws),
      close: (ws) => void fake.sockets.delete(ws),
      message(ws, raw) {
        const msg = JSON.parse(String(raw));
        const send = (frame: object): void =>
          void ws.send(JSON.stringify(frame));
        if (msg._tag === 'hello') {
          if (msg.token !== fake.token) return void ws.close();
          ws.data.authed = true;
          return send({ _tag: 'welcome', protocol: 1, groups: ['library'] });
        }
        if (msg.method === 'library.list')
          return send({ _tag: 'result', id: msg.id, result: fake.games });
        if (msg.method === 'library.launch') return void fake.launches++;
        if (msg.method === 'downloads.watch') {
          const id = msg.id;
          const download = {
            id: '1',
            status: 'queued',
            progress: 0,
            size: 0,
            speed: 0,
          };
          send({ _tag: 'snapshot', id, snapshot: [] });
          send({ _tag: 'update', id, update: { _tag: 'Upsert', download } });
          send({ _tag: 'update', id, update: { _tag: 'Removed', id: '1' } });
        }
        if (msg.method === 'library.watch') {
          send({ _tag: 'snapshot', id: msg.id, snapshot: fake.games });
          fake.onSubscribe(ws, msg.id);
        }
      },
    },
  });
  fake.port = fake.server.port!;
};

/** Drops every connection, then comes back on the same port, new token. */
const restart = (): void => {
  fake.server?.stop(true);
  start();
};

let client: OGIClient | undefined;
const live = (): OGIClient => {
  if (!fake.server) start();
  client = OGIClient.live({
    credentials: Effect.sync(() => ({
      url: `ws://127.0.0.1:${fake.port}/client`,
      token: fake.token,
    })),
    retryDelay: '20 millis',
  });
  return client;
};

/** Resolves on the nth value pushed. */
const collect = <A>() => {
  const values: A[] = [];
  const waiters: Array<[number, () => void]> = [];
  return {
    values,
    push: (value: A) => {
      values.push(value);
      for (const [n, resolve] of waiters) if (values.length >= n) resolve();
    },
    nth: (n: number) =>
      new Promise<void>((resolve) =>
        values.length >= n ? resolve() : waiters.push([n, resolve])
      ),
  };
};

afterEach(async () => {
  await client?.close();
  client = undefined;
  fake.onSubscribe = () => {};
  fake.games = [game(1)];
});

test('calls wait for the first connection', async () => {
  const ogi = live();
  expect((await ogi.library.list()).map((g) => g.appID)).toEqual([1]);
  expect(ogi.serverGroups).toEqual(['library']);
});

test('a watch resubscribes after a restart and starts from the new snapshot', async () => {
  const ogi = live();
  const lists = collect<ReadonlyArray<number>>();
  const stop = ogi.library.subscribe((games) =>
    lists.push(games.map((g) => g.appID))
  );
  await lists.nth(1);
  fake.games = [game(2), game(3)];
  restart(); // rotates the token: the client must re-read credentials
  await lists.nth(2);
  expect(lists.values).toEqual([[1], [2, 3]]);
  stop();
});

test('connection status follows drops and reports the current state to late subscribers', async () => {
  const ogi = live();
  const status = collect<ConnectionStatus>();
  ogi.connection.subscribe(status.push);
  expect(status.values).toEqual(['connecting']);
  await status.nth(2);
  const late = collect<ConnectionStatus>();
  const stop = ogi.connection.subscribe(late.push);
  expect(late.values).toEqual(['connected']);
  stop();
  restart();
  await status.nth(4);
  await ogi.close();
  expect(status.values).toEqual([
    'connecting',
    'connected',
    'reconnecting',
    'connected',
    'closed',
  ]);
  expect(late.values).toEqual(['connected']);
  expect(ogi.serverGroups).toEqual([]);
});

test('a library subscription mirrors launch recency without duplicate updates', async () => {
  fake.games = [game(1), game(2)];
  fake.onSubscribe = (ws, id) => {
    for (const appID of [2, 2, 1]) {
      ws.send(
        JSON.stringify({
          _tag: 'update',
          id,
          update: { _tag: 'Launched', appID },
        })
      );
    }
  };
  const lists = collect<ReadonlyArray<number>>();
  const stop = live().library.subscribe((games) =>
    lists.push(games.map((g) => g.appID))
  );
  await lists.nth(3);
  stop();
  expect(lists.values).toEqual([
    [1, 2],
    [2, 1],
    [1, 2],
  ]);
});

test('downloads subscribe sends the initial empty list, additions and removals', async () => {
  const lists = collect<ReadonlyArray<string>>();
  const stop = live().downloads.subscribe((downloads) =>
    lists.push(downloads.map((d) => d.id))
  );
  await lists.nth(3);
  stop();
  expect(lists.values).toEqual([[], ['1'], []]);
});

test('a throwing listener does not stop later events', async () => {
  const lists = collect<ReadonlyArray<string>>();
  const stop = live().downloads.subscribe((downloads) => {
    lists.push(downloads.map((d) => d.id));
    if (lists.values.length === 1) throw new Error('view broke');
  });
  await lists.nth(3);
  stop();
  expect(lists.values).toEqual([[], ['1'], []]);
});

test('a call cut off by a drop fails and is never re-sent', async () => {
  const ogi = live();
  await ogi.library.list();
  const before = fake.launches;
  const launch = ogi.library
    .launch({ appID: 1 })
    .catch((e: ProtocolError) => e);
  while (fake.launches === before) await Bun.sleep(5);
  restart();
  expect(((await launch) as ProtocolError).tag).toBe('Disconnected');
  // The next call goes out on the new connection; the old one stays dead.
  expect((await ogi.library.list()).length).toBe(1);
  expect(fake.launches).toBe(before + 1);
});

test('a stream the server fails reaches onError instead of resubscribing', async () => {
  fake.onSubscribe = (ws, id) =>
    ws.send(
      JSON.stringify({
        _tag: 'end',
        id,
        error: { _tag: 'DatabaseError', message: 'disk gone' },
      })
    );
  const ogi = live();
  const errors = collect<string>();
  let snapshots = 0;
  ogi.library.subscribe(
    () => void snapshots++,
    (error) => errors.push(error.tag)
  );
  await errors.nth(1);
  await Bun.sleep(50);
  expect(errors.values).toEqual(['DatabaseError']);
  expect(snapshots).toBe(1);
});

test('close ends the client: waiting calls fail, disconnected settles', async () => {
  fake.server?.stop(true);
  fake.server = undefined;
  const ogi = OGIClient.live({
    credentials: Effect.fail('app not running'),
    retryDelay: '20 millis',
  });
  const waiting = ogi.library.list().catch((e: ProtocolError) => e);
  await ogi.close();
  expect(((await waiting) as ProtocolError).tag).toBe('Disconnected');
  expect(await ogi.disconnected).toBe('Client closed');
});

test('a call with no connection fails after connectTimeout', async () => {
  client = OGIClient.live({
    credentials: Effect.fail('app not running'),
    retryDelay: '20 millis',
    connectTimeout: '100 millis',
  });
  const error = (await client.library
    .launch({ appID: 1 })
    .catch((e: ProtocolError) => e)) as ProtocolError;
  expect(error.tag).toBe('Disconnected');
});
