import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { QBittorrent, type Torrent, TorrentState } from '@ctrl/qbittorrent';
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
import { RETRY_STATUS, retryable, Transient } from './engines';
import { type DownloadRoots, safePath } from './paths';
import { withinShutdown } from './shutdown';

/** WebTorrent client options; tests turn peer discovery off to stay offline. */
export type WebTorrentOptions = WebTorrent.Options & {
  natUpnp?: boolean;
  natPmp?: boolean;
};

/** Marks qBittorrent torrents this host added (not adopted, see `claimOf`). */
const TAG = 'ogi';
const POLL_MS = 500;
/** How often a finished seed is polled (only its ratio still changes). */
const SEED_POLL_MS = 15_000;
/** Polls to wait for qBittorrent to list a torrent it accepted. */
const LOOKUP_POLLS = 60;
/** The same for a control sent before then, `LISTING_MS` apart. */
const LISTING_POLLS = 50;
const LISTING_MS = 100;
/** States whose `progress` says nothing yet about finished files. */
const UNSETTLED: ReadonlySet<TorrentState> = new Set([
  TorrentState.Allocating,
  TorrentState.CheckingDL,
  TorrentState.CheckingUP,
  TorrentState.CheckingResumeData,
  TorrentState.QueuedForChecking,
  TorrentState.Moving,
]);

type Snapshot = {
  readonly done: boolean;
  readonly paused: boolean;
  readonly progress: number;
  readonly speed: number;
  readonly size: number;
  readonly ratio: number;
  /** Retried only when `retryable` (see `engines.ts`) says so. */
  readonly error?: Error;
};

/** One torrent inside a local client. */
type Client = {
  /** Undefined until the client lists the torrent. */
  readonly poll: () => Promise<Snapshot | undefined>;
  /** Each file's path inside the save folder. */
  readonly files: () => Promise<readonly string[]>;
  readonly pause: () => Promise<void>;
  readonly resume: () => Promise<void>;
  /**
   * Drops the torrent and keeps its files: an update's torrent shares them
   * with the installed game, so the pipeline decides what it owns.
   */
  readonly remove: () => Promise<void>;
  /**
   * Stops it writing, for a host shutdown. Resuming the download starts the
   * same torrent again (qBittorrent: the stopped one it still lists).
   */
  readonly halt: () => Promise<void>;
};

const finite = (value: number): number => (Number.isFinite(value) ? value : 0);
/** The names at the top of the save folder that `files` live under. */
const topEntries = (files: readonly string[]): string[] => [
  ...new Set(
    files
      .map((file) => file.split(/[/\\]/)[0]!)
      .filter((name) => name && name !== '.' && name !== '..')
  ),
];
/** Windows paths ignore case; qBittorrent may report either separator. */
const samePath = (a: string, b: string): boolean => {
  const normal = (path: string) => {
    const slashed = path.replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
  };
  return normal(a) === normal(b);
};

async function fetchTorrent(link: string): Promise<Uint8Array<ArrayBuffer>> {
  const url = new URL(link);
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error('Torrent files must be HTTP or HTTPS links');
  const transient = (cause: unknown) => {
    throw new Transient(formatError(cause));
  };
  const response = await fetch(url, {
    signal: AbortSignal.timeout(30_000),
  }).catch(transient);
  if (!response.ok) {
    const message = `Torrent file request failed with HTTP ${response.status}`;
    throw RETRY_STATUS.has(response.status)
      ? new Transient(message)
      : new Error(message);
  }
  return new Uint8Array(await response.arrayBuffer().catch(transient));
}

/**
 * Whether a torrent qBittorrent already has is ours to pick up (after a
 * restart). One the old backend (or the user) started is untagged: saving
 * into the same folder lets it be adopted, and like ours it is only ever
 * dropped with its files kept. A different folder is the user's.
 */
export const claimOf = (
  existing: { readonly tags: string; readonly save_path: string },
  folder: string
): 'ours' | 'adopt' | 'foreign' => {
  if (!samePath(existing.save_path, folder)) return 'foreign';
  const tags = existing.tags.split(',').map((tag) => tag.trim());
  return tags.includes(TAG) ? 'ours' : 'adopt';
};

const qbitClient = (settings: SettingsRow): QBittorrent =>
  new QBittorrent({
    baseUrl: `${settings.qbitHost}:${settings.qbitPort}`,
    username: settings.qbitUsername,
    password: settings.qbitPassword,
    timeout: 10_000,
  });

/**
 * Drops (keeping files) every torrent qBittorrent saves into `folder` that
 * this host may touch: its own, or an adopted one. The user's own torrents
 * elsewhere stay.
 */
async function releaseQbittorrent(
  settings: SettingsRow,
  folder: string
): Promise<void> {
  const client = qbitClient(settings);
  for (const torrent of await client.listTorrents())
    if (claimOf(torrent, folder) !== 'foreign')
      await client.removeTorrent(torrent.hash, false);
}

async function qbittorrent(
  settings: SettingsRow,
  hash: string,
  source: string | Uint8Array<ArrayBuffer>,
  folder: string
): Promise<Client> {
  const client = qbitClient(settings);
  // qBittorrent ids a hybrid (v1+v2) torrent by its v2 hash; a magnet's id
  // even changes to it once the metadata arrives.
  let id = hash;
  let listed = false;
  const find = async () => {
    const torrent =
      (await client.listTorrents({ hashes: id }))[0] ??
      (await client.listTorrents()).find(
        // Missing from the typings.
        (each: Torrent & { infohash_v1?: string }) => each.infohash_v1 === hash
      );
    if (torrent) {
      id = torrent.hash;
      listed = true;
    }
    return torrent;
  };
  /**
   * The id to control it by. An added torrent is listed a moment later, and
   * qBittorrent silently ignores a control for one it doesn't list yet.
   */
  const current = async (): Promise<string> => {
    for (let polls = 0; polls < LISTING_POLLS; polls++) {
      if ((await find()) || listed) break;
      await Bun.sleep(LISTING_MS);
    }
    return id;
  };

  const existing = await find().catch((cause: unknown) => {
    throw new Transient(`qBittorrent is unreachable: ${formatError(cause)}`);
  });
  const claim = existing ? claimOf(existing, folder) : 'ours';
  if (claim === 'foreign')
    throw new Error('This torrent is already in qBittorrent');
  // Ours or adopted: a shutdown (`halt`) may have left it stopped.
  if (existing) await client.startTorrent(id);
  else {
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
        done: torrent.progress >= 1 && !UNSETTLED.has(torrent.state),
        paused:
          torrent.state === TorrentState.StoppedDL ||
          torrent.state === TorrentState.PausedDL,
        progress: torrent.progress,
        speed: torrent.dlspeed,
        size: torrent.size,
        ratio: finite(torrent.ratio),
        // Its own disk trouble, most likely: worth a resume.
        error:
          torrent.state === TorrentState.Error
            ? new Transient('qBittorrent reported an error')
            : torrent.state === TorrentState.MissingFiles
              ? new Transient('qBittorrent is missing the torrent files')
              : undefined,
      };
    },
    files: async () =>
      (await client.torrentFiles(await current())).map((file) => file.name),
    pause: async () => {
      await client.stopTorrent(await current());
    },
    resume: async () => {
      await client.startTorrent(await current());
    },
    // Files always stay; the pipeline decides what it owns.
    remove: async () => {
      await client.removeTorrent(await current(), false);
    },
    halt: async () => {
      await client.stopTorrent(await current());
    },
  };
}

async function webtorrent(
  client: WebTorrent.Instance,
  roots: readonly string[],
  hash: string,
  source: string | Uint8Array<ArrayBuffer>,
  folder: string
): Promise<Client> {
  // A destroyed torrent never calls back, so a second destroy must not wait
  // (`destroyed` is missing from the typings).
  const destroy = (torrent: WebTorrent.Torrent) =>
    (torrent as WebTorrent.Torrent & { destroyed: boolean }).destroyed
      ? Promise.resolve()
      : new Promise<void>((resolve, reject) =>
          torrent.destroy({ destroyStore: false }, (error) =>
            error ? reject(error) : resolve()
          )
        );
  // The client is this host's alone, so a leftover is a finished seed.
  const stale = await client.get(hash);
  if (stale) await destroy(stale);

  const torrent = client.add(
    typeof source === 'string' ? source : Buffer.from(source),
    { path: folder }
  );
  let error: Error | undefined;
  let paused = false;
  // Kept here: a torrent that fails forgets its files, but not on disk.
  let files: readonly string[] = [];
  const deselect = () => {
    for (const file of torrent.files) file.deselect();
  };
  // Until it is ready WebTorrent selects every piece itself.
  torrent.on('ready', () => {
    if (paused) deselect();
  });
  torrent.on('error', (cause) => {
    error = cause instanceof Error ? cause : new Error(cause);
  });
  // Every file has to land under the download root; one that doesn't stops
  // the torrent before it writes anything.
  torrent.on('metadata', () => {
    files = torrent.files.map((file) => file.path);
    Promise.all(files.map((file) => safePath(roots, join(folder, file)))).catch(
      (cause: Error) => {
        files = [];
        error = cause;
        destroy(torrent).catch(() => {});
      }
    );
  });

  return {
    poll: async () => ({
      // Verified pieces only; `progress` also counts unverified bytes.
      done: torrent.done,
      paused,
      progress: finite(torrent.progress),
      speed: torrent.downloadSpeed,
      size: torrent.length || 0,
      ratio: finite(torrent.ratio),
      error,
    }),
    files: async () => files,
    pause: async () => {
      paused = true;
      if (torrent.ready) deselect();
      // A paused WebTorrent drops every peer it would redial or discover, so
      // an unfinished download only stops asking for pieces.
      if (torrent.done) torrent.pause();
    },
    resume: async () => {
      paused = false;
      if (torrent.ready) for (const file of torrent.files) file.select();
      torrent.resume();
    },
    remove: () => destroy(torrent),
    halt: () => destroy(torrent),
  };
}

class TorrentJob {
  private stop?: 'cancel' | 'shutdown';
  private readonly wake = Promise.withResolvers<void>();
  private paused = false;
  /** Settles once the download ends; a finished one keeps seeding after. */
  readonly downloaded = Promise.withResolvers<EngineOutcome>();
  seeding = false;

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

  // Not gated on `paused`: an adopted torrent may have been stopped before
  // this host (or outside OGI), and starting a running one is harmless.
  async resume(): Promise<void> {
    if (this.stop) return;
    await this.client.resume();
    this.paused = false;
    await this.report({ status: this.seeding ? 'seeding' : 'downloading' });
  }

  /**
   * A cancel drops the torrent (never its files); a shutdown stops an
   * unfinished one from writing and leaves it for the next start.
   */
  end(reason: 'cancel' | 'shutdown'): void {
    this.stop ??= reason;
    this.wake.resolve();
  }

  /** Runs until cancelled, shut down, failed or no longer seeding. */
  async run(): Promise<void> {
    let missing = 0;
    let outcome: EngineOutcome = { _tag: 'Cancelled' };
    try {
      while (!this.stop) {
        // An unreachable client (qBittorrent restarting) is worth a resume.
        // An `end` doesn't wait for a stalled poll.
        const snapshot = await Promise.race([
          this.client.poll(),
          this.wake.promise.then(() => undefined),
        ]).catch((cause) => {
          throw new Transient(formatError(cause));
        });
        if (this.stop) break;
        if (snapshot?.error) throw snapshot.error;
        // Only consecutive misses count; a listed torrent resets the wait.
        if (snapshot) missing = 0;
        if (!snapshot) {
          // A seed removed in the user's client is simply over.
          if (this.seeding) break;
          if (++missing >= LOOKUP_POLLS)
            throw new Transient('The torrent client never listed the torrent');
        } else if (snapshot.done || this.seeding) {
          // Once finished it stays so, even if the user rechecks or moves it.
          // The client keeps seeding; the card reports it until setup runs.
          await this.report({
            status: 'seeding',
            progress: 1,
            speed: 0,
            size: snapshot.size,
            ratio: snapshot.ratio,
          });
          if (!this.seeding) {
            this.seeding = true;
            // Unknown (the client could not list them): an update goes in place.
            const entries = await this.client
              .files()
              .then(topEntries, () => undefined);
            this.downloaded.resolve({ _tag: 'Completed', entries });
          }
        } else {
          // The client's own state wins: a torrent stopped or started there
          // (or adopted while stopped) shows as it really is.
          this.paused = snapshot.paused;
          const paused = snapshot.paused;
          await this.report({
            status: paused ? 'paused' : 'downloading',
            progress: snapshot.progress,
            speed: paused ? 0 : snapshot.speed,
            size: snapshot.size,
            ratio: snapshot.ratio,
          });
        }
        await Promise.race([
          Bun.sleep(this.seeding ? SEED_POLL_MS : POLL_MS),
          this.wake.promise,
        ]);
      }
    } catch (cause) {
      if (!this.stop)
        outcome = {
          _tag: 'Failed',
          error: formatError(cause),
          retryable: retryable(cause),
        };
    }
    if (this.stop === 'shutdown') {
      outcome = {
        _tag: 'Failed',
        error: 'The torrent engine stopped',
        retryable: true,
      };
      if (!this.seeding) await this.client.halt().catch(() => {});
    } else {
      // What it had started writing, the only part a failure or cancel may
      // delete.
      if (!this.seeding)
        outcome = {
          ...outcome,
          entries: await this.client.files().then(topEntries, () => []),
        };
      await this.client.remove().catch(() => {});
    }
    // No-op once completed: a seed's end is not the download's outcome.
    this.downloaded.resolve(outcome);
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
  roots: DownloadRoots,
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
        { hash: string; folder: string; job: TorrentJob; done: Promise<void> }
      >();
      type Local = { client: WebTorrent.Instance; error?: Error };
      let local: Local | undefined;

      // Registered after `http` is built, so this runs before its finalizers.
      // Bounded by the stop budget, so a client that never answers can't
      // hold the host past the shell's kill.
      yield* Effect.addFinalizer(() =>
        withinShutdown(
          Effect.promise(async () => {
            for (const task of active.values()) task.job.end('shutdown');
            await Promise.all([...active.values()].map((task) => task.done));
            // An errored client destroyed itself and is no longer `local`.
            const client = local?.client;
            if (client)
              await new Promise<void>((done) => client.destroy(() => done()));
          }).pipe(Effect.interruptible)
        )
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
          const allowed = yield* attempt(roots);
          const target = yield* attempt(() => safePath(allowed, folder));
          // A .torrent that can't be fetched ends the download like a
          // failed transfer, so a dead link (a 404) fails for good instead
          // of parking.
          const fetched =
            kind === 'magnet'
              ? undefined
              : yield* Effect.either(
                  Effect.tryPromise({
                    try: () => fetchTorrent(link),
                    catch: (cause) => cause,
                  })
                );
          if (fetched?._tag === 'Left')
            return {
              id: randomUUID(),
              done: Effect.succeed<EngineOutcome>({
                _tag: 'Failed',
                error: `Failed to start torrent: ${formatError(fetched.left)}`,
                retryable: retryable(fetched.left),
              }),
            };
          const source = fetched?.right ?? link;
          const hash = yield* getTorrentInfoHash(source).pipe(
            Effect.mapError(startFailed)
          );
          const previous = [...active.values()].find(
            (task) => task.hash === hash
          );
          if (previous && !previous.job.seeding)
            return yield* startFailed('this torrent is already downloading');
          // A finished seed of the same torrent makes way (files stay).
          if (previous)
            yield* Effect.promise(() => {
              previous.job.end('cancel');
              return previous.done;
            });

          const open = async (): Promise<Client> => {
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
                  // Client errors (e.g. a port) fail every torrent it holds
                  // and destroy the client, so the next start makes a new one.
                  state.client.on('error', (cause: Error | string) => {
                    state.error =
                      cause instanceof Error ? cause : new Error(cause);
                    if (local === state) local = undefined;
                  });
                  local = state;
                }
                const shared = local;
                const torrent = await webtorrent(
                  shared.client,
                  allowed,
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
          };
          // An unreachable client (qBittorrent's WebUI down) parks the
          // download to resume later; anything else fails its start.
          const opened = yield* Effect.either(
            Effect.tryPromise({ try: () => open(), catch: (cause) => cause })
          );
          if (opened._tag === 'Left') {
            if (!retryable(opened.left)) return yield* startFailed(opened.left);
            return {
              id: randomUUID(),
              done: Effect.succeed<EngineOutcome>({
                _tag: 'Failed',
                error: `Failed to start torrent: ${formatError(opened.left)}`,
                retryable: true,
              }),
            };
          }
          const client = opened.right;

          const id = randomUUID();
          const job = new TorrentJob(client, (patch) =>
            Effect.runPromise(downloads.report(id, patch))
          );
          // Registered until seeding stops, so its controls still reach it.
          const done = job.run().finally(() => active.delete(id));
          active.set(id, { hash, folder: target, job, done });
          return { id, done: Effect.promise(() => job.downloaded.promise) };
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

      /**
       * Before the pipeline deletes `folder`: the running job saving there
       * ends, and qBittorrent drops any it still lists (after a restart no
       * job is running for it).
       */
      const release = (folder: string) =>
        Effect.gen(function* () {
          for (const [id, task] of active)
            if (samePath(task.folder, folder)) yield* cancel(id);
          const current = yield* settings.get.pipe(Effect.option);
          if (
            current._tag === 'Some' &&
            current.value.torrentClient === 'qbittorrent'
          )
            yield* Effect.tryPromise(() =>
              releaseQbittorrent(current.value, folder)
            ).pipe(Effect.ignore);
        });

      return Context.make(Engines, {
        direct: engines.direct,
        torrent: start,
        cancel,
        discard: engines.discard,
        release,
      }).pipe(
        Context.add(DownloadControl, {
          pause: route('pause'),
          resume: route('resume'),
          cancel: (id) => (active.has(id) ? cancel(id) : control.cancel(id)),
        })
      );
    })
  );
