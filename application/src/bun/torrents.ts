import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { QBittorrent, TorrentState } from '@ctrl/qbittorrent';
import {
  DownloadControl,
  type DownloadPatch,
  Downloads,
  type EngineOutcome,
  Engines,
} from '@ogi-sdk/core';
import { DownloadError, formatError } from '@ogi-sdk/errors';
import { Context, Effect, Layer } from 'effect';
import WebTorrent from 'webtorrent';
import { Settings } from '../lib/settings-service';
import type { Settings as SettingsRow } from '../lib/state';
import { getTorrentInfoHash } from '../lib/torrent-hash';
import { safePath } from './paths';

/** WebTorrent client options; tests turn peer discovery off to stay offline. */
export type WebTorrentOptions = WebTorrent.Options & {
  natUpnp?: boolean;
  natPmp?: boolean;
};

/** Marks qBittorrent torrents this host added, so it never adopts others. */
const TAG = 'ogi';
const POLL_MS = 500;
/** Polls to wait for qBittorrent to list a torrent it accepted. */
const LOOKUP_POLLS = 60;

type Snapshot = {
  readonly done: boolean;
  readonly paused: boolean;
  readonly progress: number;
  readonly speed: number;
  readonly size: number;
  readonly ratio: number;
  readonly error?: string;
};

/** One torrent inside a local client. */
type Client = {
  /** Undefined until the client lists the torrent. */
  readonly poll: () => Promise<Snapshot | undefined>;
  readonly pause: () => Promise<void>;
  readonly resume: () => Promise<void>;
  /** Drops the torrent; `files` also deletes what it wrote. */
  readonly remove: (files: boolean) => Promise<void>;
};

const finite = (value: number): number => (Number.isFinite(value) ? value : 0);
const samePath = (a: string, b: string): boolean =>
  a.replace(/\\/g, '/').replace(/\/+$/, '') ===
  b.replace(/\\/g, '/').replace(/\/+$/, '');

async function fetchTorrent(link: string): Promise<Uint8Array<ArrayBuffer>> {
  const url = new URL(link);
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error('Torrent files must be HTTP or HTTPS links');
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok)
    throw new Error(`Torrent file request failed with HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

async function qbittorrent(
  settings: SettingsRow,
  hash: string,
  source: string | Uint8Array<ArrayBuffer>,
  folder: string
): Promise<Client> {
  const client = new QBittorrent({
    baseUrl: `${settings.qbitHost}:${settings.qbitPort}`,
    username: settings.qbitUsername,
    password: settings.qbitPassword,
    timeout: 10_000,
  });
  const find = async () => (await client.listTorrents({ hashes: hash }))[0];

  const existing = await find();
  if (existing) {
    // Only our own torrent for the same folder is picked up, e.g. after a
    // restart; anything else belongs to the user.
    const tags = existing.tags.split(',').map((tag) => tag.trim());
    if (!tags.includes(TAG) || !samePath(existing.save_path, folder))
      throw new Error('This torrent is already in qBittorrent');
  } else {
    const options = { savepath: folder, tags: TAG };
    await (typeof source === 'string'
      ? client.addMagnet(source, options)
      : client.addTorrent(source, options));
  }

  return {
    poll: async () => {
      const torrent = await find();
      if (!torrent) return undefined;
      return {
        done: torrent.progress >= 1,
        paused:
          torrent.state === TorrentState.StoppedDL ||
          torrent.state === TorrentState.PausedDL,
        progress: torrent.progress,
        speed: torrent.dlspeed,
        size: torrent.size,
        ratio: finite(torrent.ratio),
        error:
          torrent.state === TorrentState.Error
            ? 'qBittorrent reported an error'
            : torrent.state === TorrentState.MissingFiles
              ? 'qBittorrent is missing the torrent files'
              : undefined,
      };
    },
    pause: async () => {
      await client.stopTorrent(hash);
    },
    resume: async () => {
      await client.startTorrent(hash);
    },
    remove: async (files) => {
      await client.removeTorrent(hash, files);
    },
  };
}

async function webtorrent(
  client: WebTorrent.Instance,
  root: string,
  hash: string,
  source: string | Uint8Array<ArrayBuffer>,
  folder: string
): Promise<Client> {
  const destroy = (torrent: WebTorrent.Torrent, files: boolean) =>
    new Promise<void>((resolve, reject) =>
      torrent.destroy({ destroyStore: files }, (error) =>
        error ? reject(error) : resolve()
      )
    );
  // The client is this host's alone, so a leftover is a finished seed.
  const stale = await client.get(hash);
  if (stale) await destroy(stale, false);

  const torrent = client.add(
    typeof source === 'string' ? source : Buffer.from(source),
    { path: folder }
  );
  let error: string | undefined;
  let unsafe = false;
  let paused = false;
  torrent.on('error', (cause) => {
    error = formatError(cause);
  });
  // Every file has to land under the download root.
  torrent.on('metadata', () => {
    Promise.all(
      torrent.files.map((file) => safePath(root, join(folder, file.path)))
    ).catch((cause) => {
      error = formatError(cause);
      unsafe = true;
      torrent.pause();
    });
  });

  return {
    poll: async () => ({
      done: torrent.done,
      paused,
      progress: finite(torrent.progress),
      speed: torrent.downloadSpeed,
      size: torrent.length || 0,
      ratio: finite(torrent.ratio),
      error,
    }),
    pause: async () => {
      paused = true;
      for (const file of torrent.files) file.deselect();
      torrent.pause();
    },
    resume: async () => {
      paused = false;
      for (const file of torrent.files) file.select();
      torrent.resume();
    },
    // Never let the store delete paths that failed the root check.
    remove: (files) => destroy(torrent, files && !unsafe),
  };
}

class TorrentJob {
  private stop?: 'cancel' | 'shutdown';
  private readonly wake = Promise.withResolvers<void>();
  private paused = false;

  constructor(
    private readonly client: Client,
    private readonly report: (patch: DownloadPatch) => Promise<void>
  ) {}

  async pause(): Promise<void> {
    if (this.stop || this.paused) return;
    await this.client.pause();
    this.paused = true;
    await this.report({ status: 'paused', speed: 0 });
  }

  async resume(): Promise<void> {
    if (this.stop || !this.paused) return;
    await this.client.resume();
    this.paused = false;
    await this.report({ status: 'downloading' });
  }

  /** A cancel deletes the torrent's files; a shutdown leaves them to resume. */
  end(reason: 'cancel' | 'shutdown'): void {
    this.stop ??= reason;
    this.wake.resolve();
  }

  async run(): Promise<EngineOutcome> {
    let missing = 0;
    try {
      while (!this.stop) {
        const snapshot = await this.client.poll();
        if (snapshot?.error) throw new Error(snapshot.error);
        if (!snapshot) {
          if (++missing >= LOOKUP_POLLS)
            throw new Error('The torrent client never listed the torrent');
        } else if (snapshot.done) {
          // The client keeps seeding; the card reports it until setup runs.
          await this.report({
            status: 'seeding',
            progress: 1,
            speed: 0,
            size: snapshot.size,
            ratio: snapshot.ratio,
          });
          return { _tag: 'Completed' };
        } else {
          const paused = this.paused || snapshot.paused;
          await this.report({
            status: paused ? 'paused' : 'downloading',
            progress: snapshot.progress,
            speed: paused ? 0 : snapshot.speed,
            size: snapshot.size,
            ratio: snapshot.ratio,
          });
        }
        await Promise.race([Bun.sleep(POLL_MS), this.wake.promise]);
      }
    } catch (cause) {
      if (!this.stop) {
        await this.client.remove(true).catch(() => {});
        return { _tag: 'Failed', error: formatError(cause) };
      }
    }
    if (this.stop === 'shutdown')
      return { _tag: 'Failed', error: 'The torrent engine stopped' };
    await this.client.remove(true).catch(() => {});
    return { _tag: 'Cancelled' };
  }
}

const startFailed = (cause: unknown) =>
  new DownloadError({
    message: `Failed to start torrent: ${formatError(cause)}`,
    cause,
  });

/**
 * Adds local torrents (qBittorrent or in-process WebTorrent, per settings) to
 * the `http` engines. Controls for ids this layer started stay here; every
 * other id goes to `http`.
 */
export const withTorrents = (
  root: string,
  http: Layer.Layer<Engines | DownloadControl, never, Downloads>,
  options: WebTorrentOptions = {}
): Layer.Layer<Engines | DownloadControl, never, Downloads | Settings> =>
  Layer.scopedContext(
    Effect.gen(function* () {
      const base = yield* Layer.build(http);
      const engines = Context.get(base, Engines);
      const control = Context.get(base, DownloadControl);
      const downloads = yield* Downloads;
      const settings = yield* Settings;
      const active = new Map<
        string,
        { hash: string; job: TorrentJob; done: Promise<EngineOutcome> }
      >();
      type Local = { client: WebTorrent.Instance; error?: string };
      let local: Local | undefined;

      // Registered after `http` is built, so this runs before its finalizers.
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          for (const task of active.values()) task.job.end('shutdown');
          await Promise.all([...active.values()].map((task) => task.done));
          const client = local?.client;
          if (client)
            await new Promise<void>((done) => client.destroy(() => done()));
        })
      );

      const attempt = <A>(run: () => Promise<A>) =>
        Effect.tryPromise({ try: run, catch: startFailed });

      const start = (
        kind: 'torrent' | 'magnet',
        link: string,
        folder: string
      ) =>
        Effect.gen(function* () {
          const current = yield* settings.get.pipe(
            Effect.mapError(startFailed)
          );
          const target = yield* attempt(() => safePath(root, folder));
          const source =
            kind === 'magnet' ? link : yield* attempt(() => fetchTorrent(link));
          const hash = yield* getTorrentInfoHash(source).pipe(
            Effect.mapError(startFailed)
          );
          if ([...active.values()].some((task) => task.hash === hash))
            return yield* startFailed('this torrent is already downloading');

          const client = yield* attempt(async () => {
            switch (current.torrentClient) {
              case 'qbittorrent':
                return qbittorrent(current, hash, source, target);
              case 'webtorrent': {
                if (!local) {
                  const state: Local = {
                    // utp-native needs libuv timers Bun lacks (it aborts
                    // the process), so peers connect over TCP/WebRTC only.
                    client: new WebTorrent({ ...options, utp: false }),
                  };
                  // Client errors (e.g. a port) fail every torrent it holds.
                  state.client.on('error', (cause: Error | string) => {
                    state.error = formatError(cause);
                  });
                  local = state;
                }
                const shared = local;
                const torrent = await webtorrent(
                  shared.client,
                  root,
                  hash,
                  source,
                  target
                );
                return {
                  ...torrent,
                  poll: async () => {
                    const snapshot = await torrent.poll();
                    return shared.error && snapshot
                      ? { ...snapshot, error: shared.error }
                      : snapshot;
                  },
                };
              }
              default:
                throw new Error(
                  `${current.torrentClient} is not a local torrent client`
                );
            }
          });

          const id = randomUUID();
          const job = new TorrentJob(client, (patch) =>
            Effect.runPromise(downloads.report(id, patch))
          );
          const done = job.run().finally(() => active.delete(id));
          active.set(id, { hash, job, done });
          return { id, done: Effect.promise(() => done) };
        });

      const cancel = (id: string) => {
        const task = active.get(id);
        if (!task) return engines.cancel(id);
        return Effect.promise(async () => {
          task.job.end('cancel');
          await task.done;
        });
      };

      const route =
        (action: 'pause' | 'resume') =>
        (id: string): Effect.Effect<void, DownloadError> => {
          const task = active.get(id);
          if (!task) return control[action](id);
          return Effect.tryPromise({
            try: () => task.job[action](),
            catch: (cause) =>
              new DownloadError({
                downloadId: id,
                message: `Failed to ${action} torrent: ${formatError(cause)}`,
                cause,
              }),
          });
        };

      return Context.make(Engines, {
        direct: engines.direct,
        torrent: start,
        cancel,
      }).pipe(
        Context.add(DownloadControl, {
          pause: route('pause'),
          resume: route('resume'),
          cancel: (id) => (active.has(id) ? cancel(id) : control.cancel(id)),
        })
      );
    })
  );
