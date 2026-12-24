import { afterEach, beforeEach, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DownloadControl,
  Downloads,
  DownloadsLive,
  type EngineOutcome,
  Engines,
} from '@ogi-sdk/core';
import type { Download } from '@ogi-sdk/protocol';
import { Effect, Layer, ManagedRuntime } from 'effect';
import WebTorrent from 'webtorrent';
import { Settings, type SettingsShape } from '../lib/settings-service';
import { DEFAULT_SETTINGS, type TorrentClient } from '../lib/state';
import { directEngines } from './engines';
import { claimOf, type WebTorrentOptions, withTorrents } from './torrents';

test('a qBittorrent torrent is adopted only for the same folder', () => {
  const folder = '/dl/Game/';
  // Ours, or the old backend's untagged one in the same folder.
  expect(claimOf({ tags: 'x, ogi', save_path: '/dl/Game' }, folder)).toBe(
    'ours'
  );
  expect(claimOf({ tags: '', save_path: '/dl/Game' }, folder)).toBe('adopt');
  // Anywhere else it is the user's, tagged or not.
  expect(claimOf({ tags: 'ogi', save_path: '/other' }, folder)).toBe('foreign');
  expect(claimOf({ tags: '', save_path: '/other' }, folder)).toBe('foreign');
});

// ---- a host on loopback -----------------------------------------------------

// Peer discovery off: magnets name their one peer (`x.pe`) on loopback.
const offline: WebTorrentOptions = {
  dht: false,
  tracker: false,
  lsd: false,
  utp: false,
  webSeeds: false,
  natUpnp: false,
  natPmp: false,
};

let root: string;
let cleanups: (() => Promise<unknown>)[];
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ogi-torrent-')));
  cleanups = [() => rm(root, { recursive: true, force: true })];
});
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

/** The engines as the host wires them, driven with promises. */
const startHost = async (torrentClient: TorrentClient, qbitPort = 0) => {
  const roots = async () => [root];
  const runtime = ManagedRuntime.make(
    withTorrents(roots, directEngines(roots), offline).pipe(
      Layer.provideMerge(DownloadsLive),
      Layer.provide(
        Layer.succeed(Settings, {
          get: Effect.succeed({
            ...DEFAULT_SETTINGS,
            torrentClient,
            qbitPort: String(qbitPort),
          }),
        } as unknown as SettingsShape)
      )
    )
  );
  cleanups.push(() => runtime.dispose());
  const engines = await runtime.runPromise(Engines);
  const control = await runtime.runPromise(DownloadControl);
  const downloads = await runtime.runPromise(Downloads);
  const go = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
    runtime.runPromise(effect);
  return {
    stop: () => runtime.dispose(),
    start: async (link: string) => {
      const { id, done } = await go(
        engines.torrent('magnet', link, join(root, 'game'))
      );
      const outcome: Promise<EngineOutcome> = go(done);
      return {
        outcome,
        card: () => go(downloads.get(id)),
        pause: () => go(control.pause(id)),
        resume: () => go(control.resume(id)),
        cancel: () => go(engines.cancel(id)),
      };
    },
  };
};

const until = async (check: () => boolean | Promise<boolean>) => {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting');
    await Bun.sleep(20);
  }
};

// ---- WebTorrent, against a real seeder ----------------------------------------

const PIECE = 16 * 1024;
const PIECES = 192;

/**
 * Seeds `pack/` (a.bin, b.bin) behind a TCP gate: `hold` keeps back what the
 * seeder sends after its handshake, `drop` cuts every connection.
 */
const seed = async (uploadLimit = -1) => {
  const files = ['a.bin', 'b.bin'].map((name) =>
    Object.assign(randomBytes((PIECES / 2) * PIECE), { name })
  );
  const seeder = new WebTorrent({ ...offline, uploadLimit } as typeof offline);
  cleanups.push(
    () => new Promise<void>((done) => seeder.destroy(() => done()))
  );
  const torrent = await new Promise<WebTorrent.Torrent>((resolve) =>
    seeder.seed(
      files,
      {
        name: 'pack',
        announce: [],
        pieceLength: PIECE,
        path: join(root, 'seed'),
      } as object,
      resolve
    )
  );
  const upstream = (
    seeder as unknown as { address(): { port: number } }
  ).address().port;

  const HANDSHAKE = 68;
  const sockets = new Set<Socket>();
  let held: (() => void)[] | undefined;
  let accepted = 0;
  const gate: Server = createServer((down) => {
    accepted++;
    const up = connect(upstream, '127.0.0.1');
    for (const socket of [down, up]) {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => {
        sockets.delete(socket);
        down.destroy();
        up.destroy();
      });
    }
    down.on('data', (data) => up.write(data));
    let sent = 0;
    up.on('data', (data: Buffer) => {
      const now = held ? data.subarray(0, Math.max(0, HANDSHAKE - sent)) : data;
      const later = data.subarray(now.length);
      sent += data.length;
      if (now.length) down.write(now);
      if (later.length) held?.push(() => down.write(later));
    });
  });
  await new Promise<void>((done) => gate.listen(0, '127.0.0.1', done));
  const drop = () => {
    for (const socket of sockets) socket.destroy();
  };
  cleanups.push(async () => {
    drop();
    gate.close();
  });
  const { port } = gate.address() as { port: number };
  return {
    magnet: `magnet:?xt=urn:btih:${torrent.infoHash}&x.pe=127.0.0.1:${port}`,
    drop,
    accepted: () => accepted,
    hold: () => {
      held = [];
    },
    release: () => {
      const waiting = held ?? [];
      held = undefined;
      for (const send of waiting) send();
    },
    /** Whether every file landed byte for byte. */
    landed: async () => {
      for (const file of files) {
        const saved = Bun.file(join(root, 'game', 'pack', file.name));
        if (!Buffer.from(await saved.arrayBuffer()).equals(file)) return false;
      }
      return true;
    },
  };
};

test('WebTorrent survives a pause, a dropped peer and a host restart', async () => {
  const source = await seed(512 * 1024);
  const first = await startHost('webtorrent');
  const started = await first.start(source.magnet);
  const progress = async () => (await started.card())?.progress ?? 0;
  await until(async () => (await progress()) > 0.1);
  const card = (await started.card()) as Download;
  expect(card).toMatchObject({ status: 'downloading', size: PIECES * PIECE });
  expect(card.speed).toBeGreaterThan(0);

  await started.pause();
  // Blocks already asked for may still land; then it stands still.
  await until(async () => {
    const before = await progress();
    await Bun.sleep(1200);
    return before === (await progress());
  });
  const paused = await progress();
  expect(await started.card()).toMatchObject({
    status: 'paused',
    progress: paused,
    speed: 0,
  });
  await started.resume();
  await until(async () => (await progress()) > paused);

  // The peer goes away mid-transfer; WebTorrent dials it again.
  source.drop();
  const dropped = await progress();
  await until(async () => (await progress()) > dropped + 0.05);
  expect(source.accepted()).toBe(2);

  await first.stop();
  expect(await started.outcome).toMatchObject({
    _tag: 'Failed',
    retryable: true,
  });

  // The next host picks up what is on disk instead of starting over.
  source.hold();
  const second = await startHost('webtorrent');
  const resumed = await second.start(source.magnet);
  await until(() => source.accepted() === 3);
  source.release();
  await until(async () => ((await resumed.card())?.progress ?? 0) > 0);
  expect((await resumed.card())?.progress).toBeGreaterThanOrEqual(paused);
  expect(await resumed.outcome).toEqual({
    _tag: 'Completed',
    entries: ['pack'],
  });
  expect(await source.landed()).toBe(true);
}, 30_000);

test('a magnet paused before its metadata arrives downloads nothing', async () => {
  const source = await seed();
  source.hold();
  const host = await startHost('webtorrent');
  const started = await host.start(source.magnet);
  await until(() => source.accepted() === 1);
  await Bun.sleep(200);
  await started.pause();
  source.release();
  await until(async () => ((await started.card())?.size ?? 0) > 0);
  await Bun.sleep(1200);
  expect((await started.card())?.status).toBe('paused');
  // At most the one piece WebTorrent tries a new peer with.
  expect((await started.card())?.progress).toBeLessThanOrEqual(1 / PIECES);

  await started.resume();
  expect((await started.outcome)._tag).toBe('Completed');
  expect(await source.landed()).toBe(true);
}, 20_000);

test('a peer lost during a pause is dialled again', async () => {
  const source = await seed(512 * 1024);
  const host = await startHost('webtorrent');
  const started = await host.start(source.magnet);
  await until(async () => ((await started.card())?.progress ?? 0) > 0);
  await started.pause();
  source.drop();
  // WebTorrent's first retry (1s) falls inside the pause.
  await Bun.sleep(1500);
  await started.resume();
  expect((await started.outcome)._tag).toBe('Completed');
  expect(await source.landed()).toBe(true);
}, 20_000);

test('a torrent the disk refuses names what it wrote', async () => {
  const source = await seed();
  // A folder where b.bin goes: a.bin lands, then the write fails.
  await mkdir(join(root, 'game', 'pack', 'b.bin'), { recursive: true });
  const host = await startHost('webtorrent');
  const started = await host.start(source.magnet);
  expect(await started.outcome).toMatchObject({
    _tag: 'Failed',
    retryable: true,
    entries: ['pack'],
  });
}, 20_000);

// ---- qBittorrent, against its WebUI contract ------------------------------------

type QbitTorrent = {
  hash: string;
  infohash_v1: string;
  tags: string;
  save_path: string;
  progress: number;
  state: string;
};
const V1 = 'dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c';
const magnet = `magnet:?xt=urn:btih:${V1}&dn=game`;

/**
 * qBittorrent's WebUI as its source has it: sessions die with the process,
 * torrents are looked up by id only, unknown ids are ignored, and an added
 * torrent is listed once libtorrent took it (`listAfter` ms later).
 */
const qbittorrent = (options: { id?: string; listAfter?: number } = {}) => {
  const id = options.id ?? V1;
  const torrents = new Map<string, QbitTorrent>();
  const calls: string[] = [];
  let sessions = 0;
  let session: string | undefined;
  const serve = (port: number) =>
    Bun.serve({
      hostname: '127.0.0.1',
      port,
      fetch: async (request) => {
        const url = new URL(request.url);
        const path = url.pathname.replace('/api/v2', '');
        const form =
          request.method === 'POST' ? await request.formData() : undefined;
        if (path === '/auth/login') {
          session = `s${++sessions}`;
          return new Response('Ok.', {
            headers: { 'Set-Cookie': `SID=${session}; HttpOnly; path=/` },
          });
        }
        if (!session || request.headers.get('Cookie') !== `SID=${session}`)
          return new Response('Forbidden', { status: 403 });
        const hashes = String(
          form?.get('hashes') ?? url.searchParams.get('hashes') ?? ''
        );
        const named = [...torrents.values()].filter((torrent) =>
          hashes.split('|').includes(torrent.hash)
        );
        if (form) calls.push(path);
        switch (path) {
          case '/app/version':
            return new Response('v5.0.0');
          case '/torrents/info':
            return Response.json(
              (hashes ? named : [...torrents.values()]).map((torrent) => ({
                ...torrent,
                size: 100,
                dlspeed: 10,
                ratio: 0,
              }))
            );
          case '/torrents/files':
            return torrents.has(url.searchParams.get('hash') ?? '')
              ? Response.json([{ name: 'pack/a.bin' }])
              : new Response('Not Found', { status: 404 });
          case '/torrents/add': {
            const added: QbitTorrent = {
              hash: id,
              infohash_v1: V1,
              tags: String(form?.get('tags')),
              save_path: String(form?.get('savepath')),
              progress: 0.5,
              state: 'downloading',
            };
            setTimeout(() => torrents.set(id, added), options.listAfter ?? 0);
            return new Response('Ok.');
          }
          case '/torrents/stop':
            for (const torrent of named) torrent.state = 'stoppedDL';
            return new Response('');
          case '/torrents/start':
            for (const torrent of named) torrent.state = 'downloading';
            return new Response('');
          case '/torrents/delete':
            expect(form?.get('deleteFiles')).toBe('false');
            for (const torrent of named) torrents.delete(torrent.hash);
            return new Response('');
          default:
            return new Response('Not Found', { status: 404 });
        }
      },
    });
  let server = serve(0);
  const port = server.port as number;
  cleanups.push(() => server.stop(true));
  return {
    port,
    calls,
    torrents,
    down: () => server.stop(true),
    up: () => {
      session = undefined;
      server = serve(port);
    },
  };
};

test('a hybrid torrent is found under its v2 id and controlled by it', async () => {
  // qBittorrent ids a v1+v2 torrent by its truncated v2 hash.
  const qbit = qbittorrent({ id: 'a'.repeat(40) });
  const host = await startHost('qbittorrent', qbit.port);
  const started = await host.start(magnet);
  await until(async () => (await started.card())?.progress === 0.5);
  const torrent = [...qbit.torrents.values()][0] as QbitTorrent;
  await started.pause();
  expect(torrent.state).toBe('stoppedDL');
  await started.resume();
  expect(torrent.state).toBe('downloading');
  await started.cancel();
  expect(await started.outcome).toEqual({
    _tag: 'Cancelled',
    entries: ['pack'],
  });
  expect(qbit.torrents.size).toBe(0);
}, 15_000);

test('a torrent cancelled before qBittorrent lists it does not stay', async () => {
  const qbit = qbittorrent({ listAfter: 700 });
  const host = await startHost('qbittorrent', qbit.port);
  const started = await host.start(magnet);
  await started.cancel();
  await Bun.sleep(1000);
  expect(qbit.torrents.size).toBe(0);
}, 15_000);

test('qBittorrent is done only once it checked and moved the files', async () => {
  const qbit = qbittorrent();
  const host = await startHost('qbittorrent', qbit.port);
  const started = await host.start(magnet);
  await until(() => qbit.torrents.size === 1);
  const torrent = [...qbit.torrents.values()][0] as QbitTorrent;
  let ended = false;
  started.outcome.then(() => {
    ended = true;
  });
  // A recheck reports how far the check got; a move is still copying.
  for (const state of ['checkingDL', 'checkingResumeData', 'moving']) {
    Object.assign(torrent, { state, progress: 1 });
    await Bun.sleep(700);
    expect(ended).toBe(false);
  }
  torrent.state = 'stalledUP';
  expect(await started.outcome).toEqual({
    _tag: 'Completed',
    entries: ['pack'],
  });
}, 15_000);

test('a download outlives a qBittorrent restart', async () => {
  const qbit = qbittorrent();
  const host = await startHost('qbittorrent', qbit.port);
  const started = await host.start(magnet);
  await until(async () => (await started.card())?.progress === 0.5);
  await qbit.down();
  expect(await started.outcome).toMatchObject({
    _tag: 'Failed',
    retryable: true,
  });
  // Still down: parked again, not failed for good.
  expect(await (await host.start(magnet)).outcome).toMatchObject({
    _tag: 'Failed',
    retryable: true,
  });

  qbit.up();
  const resumed = await host.start(magnet);
  // The torrent it still lists is picked up, not added again.
  expect(qbit.calls.filter((call) => call === '/torrents/add')).toHaveLength(1);
  Object.assign([...qbit.torrents.values()][0] as QbitTorrent, {
    state: 'uploading',
    progress: 1,
  });
  expect((await resumed.outcome)._tag).toBe('Completed');
}, 15_000);
