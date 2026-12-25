import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DownloadControl,
  Downloads,
  DownloadsLive,
  Engines,
} from '@ogi-sdk/core';
import { DownloadError } from '@ogi-sdk/errors';
import { Effect, Layer, ManagedRuntime } from 'effect';
import WebTorrent from 'webtorrent';
import { withTorrents } from '../src/bun/torrents';
import { Settings, type SettingsShape } from '../src/lib/settings-service';
import { DEFAULT_SETTINGS, type TorrentClient } from '../src/lib/state';

// Peer discovery off: every peer is added by hand on loopback.
const offline = {
  dht: false,
  tracker: false,
  lsd: false,
  utp: false,
  webSeeds: false,
  natUpnp: false,
  natPmp: false,
};
const hash = 'dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c';
const magnet = `magnet:?xt=urn:btih:${hash}&dn=game`;

type Stub = {
  hash: string;
  tags: string;
  save_path: string;
  progress: number;
  state: string;
};
let root: string;
let client: TorrentClient;
let qbit: ReturnType<typeof Bun.serve>;
let torrents: Stub[];
let calls: string[];
let httpCalls: string[];

/** Just enough of the qBittorrent WebUI API for `@ctrl/qbittorrent`. */
const serveQbit = () =>
  Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname.replace('/api/v2', '');
      const body = request.method === 'POST' ? await request.formData() : null;
      calls.push(
        `${path}${body?.has('deleteFiles') ? `:${body.get('deleteFiles')}` : ''}`
      );
      switch (path) {
        case '/auth/login':
          return new Response('Ok.', {
            headers: { 'Set-Cookie': 'SID=test; path=/' },
          });
        case '/app/version':
          return new Response('v5.0.0');
        case '/torrents/info':
          return Response.json(
            torrents.map((torrent) => ({
              ...torrent,
              size: 100,
              dlspeed: 10,
              ratio: 0,
            }))
          );
        case '/torrents/files':
          return Response.json([
            { name: 'Game.v1.0-GROUP/game.bin', size: 100, progress: 1 },
          ]);
        case '/torrents/add':
          torrents.push({
            hash,
            tags: String(body?.get('tags')),
            save_path: String(body?.get('savepath')),
            progress: 0,
            state: 'downloading',
          });
          return new Response('Ok.');
        case '/torrents/delete': {
          const gone = String(body?.get('hashes')).split('|');
          torrents = torrents.filter((torrent) => !gone.includes(torrent.hash));
          return new Response('');
        }
        default:
          return new Response('');
      }
    },
  });

// Stands in for the HTTP engines so routing is visible.
const http = Layer.succeed(Engines, {
  direct: () => Effect.die('unused'),
  torrent: () => Effect.die('unused'),
  cancel: (id) => Effect.sync(() => void httpCalls.push(`cancel ${id}`)),
  discard: () => Effect.void,
  release: () => Effect.void,
}).pipe(
  Layer.merge(
    Layer.succeed(DownloadControl, {
      pause: (id) =>
        Effect.fail(new DownloadError({ downloadId: id, message: 'http' })),
      resume: () => Effect.void,
      cancel: (id) => Effect.sync(() => void httpCalls.push(`control ${id}`)),
    })
  )
);

const host = () =>
  ManagedRuntime.make(
    withTorrents(async () => [root], http, offline).pipe(
      Layer.provideMerge(DownloadsLive),
      Layer.provide(
        Layer.succeed(Settings, {
          get: Effect.sync(() => ({
            ...DEFAULT_SETTINGS,
            torrentClient: client,
            qbitHost: 'http://127.0.0.1',
            qbitPort: String(qbit.port),
          })),
        } as unknown as SettingsShape)
      )
    )
  );
let runtime: ReturnType<typeof host>;

const until = (check: () => boolean | Promise<boolean>) =>
  runtime.runPromise(
    Effect.promise(async () => {
      while (!(await check())) await Bun.sleep(20);
    }).pipe(Effect.timeout('10 seconds'))
  );

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ogi-torrent-'));
  client = 'qbittorrent';
  torrents = [];
  calls = [];
  httpCalls = [];
  qbit = serveQbit();
  runtime = host();
});

afterEach(async () => {
  await runtime.dispose();
  await qbit.stop(true);
  await rm(root, { recursive: true, force: true });
});

test('qBittorrent download is tagged, controlled and completes', async () => {
  const engines = await runtime.runPromise(Engines);
  const control = await runtime.runPromise(DownloadControl);
  const downloads = await runtime.runPromise(Downloads);
  const folder = join(root, 'game');
  const { id, done } = await runtime.runPromise(
    engines.torrent('magnet', magnet, folder)
  );
  expect(torrents[0]).toMatchObject({ tags: 'ogi', save_path: folder });

  await runtime.runPromise(control.pause(id));
  await runtime.runPromise(control.resume(id));
  expect(calls).toContain('/torrents/stop');
  expect(calls).toContain('/torrents/start');

  const torrent = torrents[0];
  if (torrent) torrent.progress = 1;
  // Its own folder, so an update's staging leaves it where it is.
  expect(await runtime.runPromise(done)).toEqual({
    _tag: 'Completed',
    entries: ['Game.v1.0-GROUP'],
  });
  // Finished torrents keep seeding in the user's client, still under control.
  expect(torrents).toHaveLength(1);
  expect((await runtime.runPromise(downloads.get(id)))?.status).toBe('seeding');
  calls = [];
  await runtime.runPromise(control.pause(id));
  await runtime.runPromise(control.cancel(id));
  expect(calls).toContain('/torrents/stop');
  expect(calls).toContain('/torrents/delete:false');
  expect(httpCalls).toEqual([]);
});

test('qBittorrent cancel drops the torrent but never its files', async () => {
  const engines = await runtime.runPromise(Engines);
  const { id, done } = await runtime.runPromise(
    engines.torrent('magnet', magnet, join(root, 'game'))
  );
  await runtime.runPromise(engines.cancel(id));
  // What it wrote, the only part the pipeline's cancel may delete.
  expect(await runtime.runPromise(done)).toEqual({
    _tag: 'Cancelled',
    entries: ['Game.v1.0-GROUP'],
  });
  // An update's torrent shares the installed files; the pipeline owns those.
  expect(calls).toContain('/torrents/delete:false');
  expect(torrents).toEqual([]);
});

test('an adopted torrent stopped before the host started resumes', async () => {
  torrents.push({
    hash,
    tags: 'ogi',
    save_path: join(root, 'game'),
    progress: 0.5,
    state: 'stoppedDL',
  });
  const engines = await runtime.runPromise(Engines);
  const control = await runtime.runPromise(DownloadControl);
  const { id } = await runtime.runPromise(
    engines.torrent('magnet', magnet, join(root, 'game'))
  );
  await runtime.runPromise(control.resume(id));
  expect(calls).toContain('/torrents/start');
});

test("the old backend's untagged torrent in the same folder is adopted", async () => {
  torrents.push({
    hash,
    tags: '',
    save_path: join(root, 'game'),
    progress: 0.5,
    state: 'downloading',
  });
  const engines = await runtime.runPromise(Engines);
  const { id } = await runtime.runPromise(
    engines.torrent('magnet', magnet, join(root, 'game'))
  );
  expect(calls).not.toContain('/torrents/add');
  // A cancel drops it like ours (it would otherwise keep writing into a
  // folder the pipeline deletes), but never its files, and never tags it.
  await runtime.runPromise(engines.cancel(id));
  expect(calls).not.toContain('/torrents/addTags');
  expect(calls).toContain('/torrents/delete:false');
  expect(calls).not.toContain('/torrents/delete:true');
  expect(torrents).toEqual([]);
});

test('release drops a parked torrent in its folder, but not the users', async () => {
  torrents.push(
    {
      hash,
      tags: 'ogi',
      save_path: join(root, 'game'),
      progress: 0.5,
      state: 'stoppedDL',
    },
    {
      hash: 'f'.repeat(40),
      tags: '',
      save_path: join(root, 'elsewhere'),
      progress: 0.5,
      state: 'downloading',
    }
  );
  const engines = await runtime.runPromise(Engines);
  // No job runs for it: a download parked across a restart.
  await runtime.runPromise(engines.release(join(root, 'game')));
  expect(calls).toContain('/torrents/delete:false');
  expect(torrents.map((torrent) => torrent.save_path)).toEqual([
    join(root, 'elsewhere'),
  ]);
});

test('an existing user torrent is never adopted or deleted', async () => {
  torrents.push({
    hash,
    tags: '',
    save_path: join(root, 'elsewhere'),
    progress: 0.5,
    state: 'downloading',
  });
  const engines = await runtime.runPromise(Engines);
  const result = await runtime.runPromise(
    Effect.either(engines.torrent('magnet', magnet, join(root, 'game')))
  );
  expect(result._tag).toBe('Left');
  expect(calls.some((call) => call.startsWith('/torrents/delete'))).toBe(false);
  expect(torrents).toHaveLength(1);
});

test('folders outside the root are refused before any request', async () => {
  const engines = await runtime.runPromise(Engines);
  const result = await runtime.runPromise(
    Effect.either(engines.torrent('magnet', magnet, join(root, '..', 'x')))
  );
  expect(result._tag).toBe('Left');
  expect(calls).toEqual([]);
});

test('unknown ids go to the HTTP engines', async () => {
  const engines = await runtime.runPromise(Engines);
  const control = await runtime.runPromise(DownloadControl);
  await runtime.runPromise(engines.cancel('other'));
  await runtime.runPromise(control.cancel('other'));
  const paused = await runtime.runPromise(Effect.either(control.pause('x')));
  expect(httpCalls).toEqual(['cancel other', 'control other']);
  expect(paused._tag).toBe('Left');
});

test('WebTorrent downloads from a local peer and cancel cleans up', async () => {
  client = 'webtorrent';
  const seeder = new WebTorrent(offline);
  try {
    const seeded = await new Promise<WebTorrent.Torrent>((resolve) =>
      seeder.seed(
        Object.assign(Buffer.alloc(256 * 1024, 7), { name: 'game.bin' }),
        { announce: [], path: join(root, 'seed') },
        resolve
      )
    );
    const { port } = (
      seeder as unknown as { address(): { port: number } }
    ).address();
    const link = `magnet:?xt=urn:btih:${seeded.infoHash}&x.pe=127.0.0.1:${port}`;
    const engines = await runtime.runPromise(Engines);

    const first = await runtime.runPromise(
      engines.torrent('magnet', link, join(root, 'game'))
    );
    expect(await runtime.runPromise(first.done)).toEqual({
      _tag: 'Completed',
      entries: ['game.bin'],
    });
    expect(
      (await Bun.file(join(root, 'game', 'game.bin')).arrayBuffer()).byteLength
    ).toBe(256 * 1024);

    // A .torrent with no peers stalls after metadata; cancel touches only it.
    await Bun.write(join(root, 'keep.txt'), 'mine');
    const file = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response(new Uint8Array(seeded.torrentFile)),
    });
    try {
      const stalled = await runtime.runPromise(
        engines.torrent('torrent', file.url.href, join(root, 'other'))
      );
      const downloads = await runtime.runPromise(Downloads);
      await until(
        async () =>
          ((await runtime.runPromise(downloads.get(stalled.id)))?.size ?? 0) > 0
      );
      await runtime.runPromise(engines.cancel(stalled.id));
      expect(await runtime.runPromise(stalled.done)).toEqual({
        _tag: 'Cancelled',
        entries: ['game.bin'],
      });
    } finally {
      await file.stop(true);
    }
    expect(await Bun.file(join(root, 'other', 'game.bin')).exists()).toBe(
      false
    );
    expect(await Bun.file(join(root, 'game', 'game.bin')).exists()).toBe(true);
    expect(await Bun.file(join(root, 'keep.txt')).text()).toBe('mine');
  } finally {
    await new Promise<void>((done) => seeder.destroy(() => done()));
  }
}, 20_000);
