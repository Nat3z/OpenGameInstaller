import { describe, expect, test } from 'bun:test';
import type { LibraryInfo, SetupCommandData } from '@ogi-sdk/connect';
import { AddonError, DownloadError } from '@ogi-sdk/errors';
import type { Download } from '@ogi-sdk/protocol';
import {
  Deferred,
  Effect,
  Layer,
  ManagedRuntime,
  Option,
  Stream,
} from 'effect';
import { Downloads, DownloadsLive } from '../downloads/downloads';
import { EventsLive } from '../events/events';
import { LibraryLive, LibraryStore } from '../library/library';
import {
  AddonCalls,
  type ArchiveKind,
  Debrid,
  type DownloadRecord,
  type DownloadRequest,
  DownloadStore,
  type EngineOutcome,
  Engines,
  Installer,
  PipelineConfig,
  type PipelineSettings,
  SetupFiles,
  SleepLock,
} from './adapters';
import { Pipeline, PipelineLive } from './pipeline';

// The pipeline against recording fakes of every adapter. Each test drives a
// download through the real state machine and checks what each adapter saw.

const direct: DownloadRequest = {
  name: 'Game',
  downloadType: 'direct',
  files: [{ name: 'game.zip', downloadURL: 'https://cdn/game.zip' }],
  addonSource: 'addon',
  storefront: 'steam',
};
const magnet: DownloadRequest = {
  name: 'Game',
  downloadType: 'magnet',
  filename: 'Game',
  downloadURL: 'magnet:?xt=1',
  addonSource: 'addon',
  storefront: 'steam',
};

type Options = {
  torrents?: PipelineSettings['torrents'];
  /** Outcome of the engine; `hold` never finishes until released. */
  engine?: EngineOutcome | 'hold';
  setupFails?: string;
  /** Version the addon's setup reports. */
  setupVersion?: string;
  /** Redistributables fail once, then succeed. */
  redistFails?: boolean;
  /** Extraction, setup or redistributables wait on this, to act mid-step. */
  hold?: {
    extract?: Deferred.Deferred<void>;
    setup?: Deferred.Deferred<void>;
    redist?: Deferred.Deferred<void>;
  };
  /** Old files will not move back (a half-written folder in the way). */
  revertFails?: boolean;
  /** Some old files will not move aside. */
  stageFails?: boolean;
  /** Saving a record at this step fails (a full disk, say). */
  saveFailsAt?: DownloadRecord['step'];
  records?: DownloadRecord[];
  /** The files debrid hands back (default: one `game.zip`). */
  debridFiles?: string[];
  /** The torrent engine refuses to start (a bad magnet, say). */
  torrentRefuses?: string;
  /** Paths already on disk before the download. */
  existing?: string[];
  /** What a cancelled local torrent reports having written. */
  cancelEntries?: string[];
  /** Reading the settings dies once with this message. */
  configDies?: string;
  /** Removing a record from the store dies. */
  removeDies?: boolean;
};

const harness = (options: Options = {}) => {
  const calls: string[] = [];
  const saved = new Map<string, DownloadRecord>(
    (options.records ?? []).map((record) => [record.id, record])
  );
  const library = new Map<number, LibraryInfo>();
  const sleep: boolean[] = [];
  const stagedAtMove: string[][] = [];
  /** What each staging was told to keep. */
  const kept: string[][] = [];
  /** Whether each revert may replace what is in the way. */
  const replaced: boolean[] = [];
  const release = Effect.runSync(Deferred.make<EngineOutcome>());
  let setupFails = options.setupFails;
  let redistFails = options.redistFails;
  let configDies = options.configDies;
  let engineCount = 0;

  const engineDone = (): Effect.Effect<EngineOutcome> =>
    options.engine === 'hold'
      ? Deferred.await(release)
      : Effect.succeed(options.engine ?? { _tag: 'Completed' });

  const adapters = Layer.mergeAll(
    Layer.succeed(PipelineConfig, {
      get: Effect.sync(() => {
        if (configDies) {
          const message = configDies;
          configDies = undefined;
          throw new Error(message);
        }
        return {
          downloadRoot: '/dl',
          torrents: options.torrents ?? 'local',
        };
      }),
    }),
    Layer.effect(
      Engines,
      Effect.map(Downloads, (downloads) => ({
        direct: (files: readonly { path: string }[]) =>
          Effect.gen(function* () {
            const id = `engine-${++engineCount}`;
            calls.push(`direct:${files.map((file) => file.path).join(',')}`);
            // Engines report under their own id, from their own fiber, once
            // started; the pipeline has aliased the id by then.
            const progress = downloads.report(id, {
              status: 'downloading',
              progress: 0.5,
            });
            return {
              id,
              done: Effect.zipRight(progress, engineDone()),
            };
          }),
        torrent: (kind: string, _link: string, folder: string) =>
          options.torrentRefuses
            ? Effect.fail(
                new DownloadError({ message: options.torrentRefuses })
              )
            : Effect.sync(() => {
                calls.push(`torrent:${kind}:${folder}`);
                return { id: `engine-${++engineCount}`, done: engineDone() };
              }),
        // Like the real engines: a cancel settles the engine's `done`.
        cancel: (id: string) =>
          Effect.sync(() => calls.push(`cancel:${id}`)).pipe(
            Effect.zipRight(
              Deferred.succeed(release, {
                _tag: 'Cancelled',
                entries: options.cancelEntries,
              })
            )
          ),
        discard: (files: readonly { path: string }[]) =>
          Effect.sync(() =>
            calls.push(`discard:${files.map((file) => file.path).join(',')}`)
          ),
        release: (folder: string) =>
          Effect.sync(() => calls.push(`release:${folder}`)),
      }))
    ),
    Layer.succeed(Debrid, {
      resolve: (service) =>
        Effect.sync(() => {
          calls.push(`debrid:${service}`);
          return {
            zipped: service === 'torbox',
            files: (options.debridFiles ?? ['game.zip']).map((name) => ({
              link: `https://debrid/${name}`,
              name,
            })),
          };
        }),
    }),
    Layer.succeed(SetupFiles, {
      stageOldFiles: (folder, keep) =>
        Effect.sync(() => {
          calls.push(`stage:${folder}`);
          kept.push([...keep]);
          // What a crash right now would leave on disk.
          stagedAtMove.push(
            [...saved.values()].map((record) => record.staged ?? '')
          );
          return { staged: true, failed: options.stageFails ? 1 : 0 };
        }),
      revertOldFiles: (folder, replace) =>
        Effect.sync(() => {
          replaced.push(replace);
          calls.push(`revert:${folder}`);
          return !options.revertFails;
        }),
      discardOldFiles: (folder) =>
        Effect.sync(() => void calls.push(`discard:${folder}`)),
      exists: (path) => Effect.succeed((options.existing ?? []).includes(path)),
      contentRoot: (directory) => Effect.succeed(`${directory}/Game`),
      // Resolved like a Windows host would: its own separators, not the
      // record's.
      findArchive: (path, kind) => {
        if (kind === 'zip') return Effect.succeed(`${path}/game.zip`);
        const name = (options.debridFiles ?? [])
          .filter((file) => file.includes(`.${kind}`))
          .sort()[0];
        return Effect.succeed(
          name ? `${path.replaceAll('/', '\\')}\\${name}` : null
        );
      },
      extract: (_, archive, output) =>
        Effect.sync(() => calls.push(`extract:${archive}`)).pipe(
          Effect.andThen(
            options.hold?.extract
              ? Deferred.await(options.hold.extract)
              : Effect.void
          ),
          Effect.as(output)
        ),
      remove: (paths) =>
        Effect.sync(() => calls.push(`remove:${paths.join(',')}`)),
    }),
    Layer.succeed(AddonCalls, {
      requestDownload: () => Effect.succeed(direct),
      setup: (_, data: SetupCommandData, onProgress) =>
        Effect.gen(function* () {
          calls.push(`setup:${data.path}`);
          if (options.hold?.setup) yield* Deferred.await(options.hold.setup);
          yield* onProgress({ progress: 50, logs: ['unpacking'] });
          if (setupFails) {
            const message = setupFails;
            setupFails = undefined; // succeed on retry
            return yield* new AddonError({ message });
          }
          return {
            version: options.setupVersion ?? '1.0',
            cwd: data.path,
            launchExecutable: 'game.exe',
          };
        }),
    }),
    Layer.succeed(Installer, {
      install: (info) =>
        Effect.sync(() => {
          library.set(info.appID, info);
          calls.push(`install:${info.name}`);
          return options.redistFails || options.hold?.redist
            ? ('needs-redistributables' as const)
            : ('installed' as const);
        }),
      update: () => Effect.sync(() => void calls.push('update')),
      redistributables: () =>
        (options.hold?.redist
          ? Deferred.await(options.hold.redist)
          : Effect.void
        ).pipe(
          Effect.andThen(
            Effect.sync(() => {
              calls.push('redist');
              const failed = redistFails;
              redistFails = false;
              return failed ? ('partial' as const) : ('success' as const);
            })
          )
        ),
    }),
    Layer.succeed(DownloadStore, {
      list: Effect.sync(() => [...saved.values()]),
      save: (record) =>
        record.step === options.saveFailsAt && record.error === undefined
          ? Effect.fail(new DownloadError({ message: 'disk full' }))
          : Effect.sync(() => void saved.set(record.id, record)),
      remove: (id) =>
        options.removeDies
          ? Effect.die(new Error('database is locked'))
          : Effect.sync(() => void saved.delete(id)),
    }),
    Layer.succeed(SleepLock, {
      set: (active) => Effect.sync(() => void sleep.push(active)),
    }),
    LibraryLive.pipe(
      Layer.provide(
        Layer.succeed(LibraryStore, {
          get: (appID) => Effect.succeed(library.get(appID) ?? null),
          list: Effect.sync(() => [...library.values()]),
          save: () => Effect.void,
          markLaunched: () => Effect.void,
          stageRemoval: () => Effect.die('unused'),
        })
      )
    ),
    EventsLive
  );

  const runtime = ManagedRuntime.make(
    PipelineLive.pipe(
      Layer.provideMerge(adapters),
      Layer.provideMerge(DownloadsLive)
    )
  );

  /** Resolves with the download's card once `done` holds for it. */
  const until = (
    id: string,
    done: (download: Download) => boolean
  ): Promise<Download> =>
    runtime.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { snapshot, updates } = yield* (yield* Downloads).watch;
          const now = snapshot.find((d) => d.id === id);
          if (now && done(now)) return now;
          const next = yield* updates.pipe(
            Stream.filterMap((change) =>
              change._tag === 'Upsert' &&
              change.download.id === id &&
              done(change.download)
                ? Option.some(change.download)
                : Option.none()
            ),
            Stream.runHead
          );
          return Option.getOrThrow(next);
        })
      )
    );

  const pipeline = <A, E>(f: (p: Pipeline['Type']) => Effect.Effect<A, E>) =>
    runtime.runPromise(Effect.flatMap(Pipeline, f));

  return {
    calls,
    saved,
    library,
    sleep,
    release,
    runtime,
    until,
    pipeline,
    stagedAtMove,
    kept,
    replaced,
  };
};

describe('pipeline', () => {
  test('direct download runs resolve → download → setup → install', async () => {
    const h = harness();
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct })
    );
    const done = await h.until(id, (d) => d.status === 'completed');

    expect(h.calls).toEqual([
      'direct:/dl/Game/game.zip',
      'setup:/dl/Game/',
      'install:Game',
    ]);
    expect(done.name).toBe('Game');
    expect(h.library.get(7)?.launchExecutable).toBe('game.exe');
    // Installed downloads leave nothing to resume.
    expect(h.saved.size).toBe(0);
    // Awake while working, asleep again after.
    expect(h.sleep).toEqual([true, false]);
    await h.runtime.dispose();
  });

  test('engine progress lands on the pipeline card, not a second one', async () => {
    const h = harness({ engine: 'hold' });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct })
    );
    const card = await h.until(id, (d) => d.progress === 0.5);
    const all = await h.runtime.runPromise(
      Effect.scoped(Effect.flatMap(Downloads, (d) => d.watch))
    );
    expect(card.status).toBe('downloading');
    expect(all.snapshot.map((d) => d.id)).toEqual([id]);
    await Effect.runPromise(Deferred.succeed(h.release, { _tag: 'Completed' }));
    await h.until(id, (d) => d.status === 'completed');
    await h.runtime.dispose();
  });

  test("an addon's raw files wait for the lane and skip setup", async () => {
    const h = harness({ engine: 'hold' });
    const game = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct })
    );
    await h.until(game, (d) => d.status === 'downloading');
    const raw = await h.pipeline((p) =>
      p.enqueueFiles({
        name: 'Patch',
        addonSource: 'addon',
        files: [{ link: 'https://cdn/patch.bin', path: '/dl/patch.bin' }],
      })
    );
    // Queued behind the game: no engine for it yet.
    expect((await h.until(raw.id, (d) => d.name === 'Patch')).status).toBe(
      'queued'
    );
    expect(h.calls).toEqual(['direct:/dl/Game/game.zip']);
    await Effect.runPromise(Deferred.succeed(h.release, { _tag: 'Completed' }));
    expect(await Effect.runPromise(raw.done)).toEqual({ _tag: 'Completed' });
    expect(h.calls).toContain('direct:/dl/patch.bin');
    expect(h.calls.filter((call) => call.startsWith('setup'))).toEqual([
      'setup:/dl/Game/',
    ]);
    await h.runtime.dispose();
  });

  test('torbox: magnet → debrid zip → extract → setup on the content root', async () => {
    const h = harness({ torrents: 'torbox' });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: magnet })
    );
    await h.until(id, (d) => d.status === 'completed');
    expect(h.calls).toEqual([
      'debrid:torbox',
      'direct:/dl/Game/Game.zip',
      'extract:/dl/Game/game.zip',
      // Removed only after the setup step is saved.
      'remove:/dl/Game/game.zip',
      'setup:/dl/Game/game/Game/',
      'install:Game',
    ]);
    await h.runtime.dispose();
  });

  test('real-debrid: a 7z or tar payload extracts, and all its parts go', async () => {
    for (const parts of [['game.7z.001', 'game.7z.002'], ['game.tar.gz']]) {
      const h = harness({ torrents: 'realdebrid', debridFiles: parts });
      const id = await h.pipeline((p) =>
        p.enqueue({ appID: 7, request: magnet })
      );
      await h.until(id, (d) => d.status === 'completed');
      const paths = parts.map((name) => `/dl/Game/${name}`);
      const archive = `\\dl\\Game\\${parts[0]}`;
      expect(h.calls).toEqual([
        'debrid:realdebrid',
        `direct:${paths.join(',')}`,
        `extract:${archive}`,
        `remove:${[archive, ...paths.slice(1)].join(',')}`,
        'setup:\\dl\\Game\\game/Game/',
        'install:Game',
      ]);
      await h.runtime.dispose();
    }
  });

  test('real-debrid: a 7z inside an unpacked game is left alone', async () => {
    const h = harness({
      torrents: 'realdebrid',
      debridFiles: ['game.exe', 'data.7z'],
    });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: magnet })
    );
    await h.until(id, (d) => d.status === 'completed');
    expect(h.calls).toEqual([
      'debrid:realdebrid',
      'direct:/dl/Game/game.exe,/dl/Game/data.7z',
      'setup:/dl/Game/',
      'install:Game',
    ]);
    await h.runtime.dispose();
  });

  test('an update stages old files before extracting the new ones', async () => {
    const h = harness({ torrents: 'torbox' });
    h.library.set(7, {
      appID: 7,
      name: 'Game',
      version: '0.9',
      cwd: '/dl/Game',
      launchExecutable: 'game.exe',
      capsuleImage: '',
      coverImage: '',
      storefront: 'steam',
      addonsource: 'addon',
    });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: magnet, update: { version: '1.0' } })
    );
    await h.until(id, (d) => d.status === 'completed');
    // Only the download stays: a `Game/Game` install moves aside too.
    expect(h.kept).toEqual([['Game.zip', `.ogi-old-${id}-0`]]);
    // Staging after extraction would move the extracted game into old_files.
    expect(h.calls.slice(0, 4)).toEqual([
      'debrid:torbox',
      'direct:/dl/Game/Game.zip',
      'stage:/dl/Game',
      'extract:/dl/Game/game.zip',
    ]);
    // The backup goes only once the update is applied.
    expect(h.calls.slice(-3)).toEqual([
      'update',
      'discard:/dl/Game',
      `remove:/dl/Game/.ogi-old-${id}-0`,
    ]);
    await h.runtime.dispose();
  });

  test('a local torrent update downloads into its own folder', async () => {
    const installed: LibraryInfo = {
      appID: 7,
      name: 'Game',
      version: '0.9',
      cwd: '/dl/Game',
      launchExecutable: 'game.exe',
      capsuleImage: '',
      coverImage: '',
      storefront: 'steam',
      addonsource: 'addon',
    };
    // Named like the installed `Game/Game`, which must still move aside.
    const h = harness({ engine: { _tag: 'Completed', entries: ['Game'] } });
    h.library.set(7, installed);
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: magnet, update: { version: '1.0' } })
    );
    await h.until(id, (d) => d.status === 'seeding');
    expect(h.calls[0]).toBe(`torrent:magnet:/dl/Game/update-${id}`);
    expect(h.kept).toEqual([[`update-${id}`, 'Game.torrent']]);
    // Set up from inside the torrent's folder, never from `old_files`.
    expect(h.calls).toContain(`setup:/dl/Game/update-${id}/Game/`);
    expect(h.calls.slice(-2)).toEqual(['update', 'discard:/dl/Game']);
    await h.runtime.dispose();

    // One meant to patch the installed files still writes over them.
    const patch = harness();
    patch.library.set(7, installed);
    const again = await patch.pipeline((p) =>
      p.enqueue({
        appID: 7,
        request: { ...magnet, clearOldFilesBeforeUpdate: false },
        update: { version: '1.0' },
      })
    );
    await patch.until(again, (d) => d.status === 'seeding');
    expect(patch.calls[0]).toBe('torrent:magnet:/dl/Game/');
    expect(patch.calls.some((call) => call.startsWith('stage:'))).toBe(false);
    await patch.runtime.dispose();
  });

  test('cancelling mid-extraction removes the half-written folder before restoring', async () => {
    const installed: LibraryInfo = {
      appID: 7,
      name: 'Game',
      version: '0.9',
      cwd: '/dl/Game',
      launchExecutable: 'game.exe',
      capsuleImage: '',
      coverImage: '',
      storefront: 'steam',
      addonsource: 'addon',
    };
    const cancelMidExtract = async (options: Options) => {
      const h = harness({
        torrents: 'torbox',
        hold: { extract: Effect.runSync(Deferred.make<void>()) },
        ...options,
      });
      h.library.set(7, installed);
      const id = await h.pipeline((p) =>
        p.enqueue({ appID: 7, request: magnet, update: { version: '1.0' } })
      );
      await h.until(id, (d) => d.status === 'extracting');
      expect(await h.pipeline((p) => p.cancel(id))).toBe(true);
      return { h, id };
    };

    const { h, id } = await cancelMidExtract({});
    const removed = h.calls.findIndex((call) => call.startsWith('remove:'));
    expect(h.calls[removed]).toContain('/dl/Game/game');
    expect(h.calls.indexOf('revert:/dl/Game')).toBeGreaterThan(removed);
    expect(h.saved.has(id)).toBe(false);
    await h.runtime.dispose();

    // A backup that won't move back keeps its record, so it isn't lost.
    const stuck = await cancelMidExtract({ revertFails: true });
    expect(stuck.h.saved.get(stuck.id)?.error).toContain('old_files');
    await stuck.h.runtime.dispose();

    // The archive is named after the installed game's folder (`game.zip` →
    // `game/`), so extraction merges into the live install: it stays.
    const merged = await cancelMidExtract({ existing: ['/dl/Game/game'] });
    expect(
      merged.h.calls.some(
        (call) => call.startsWith('remove:') && call.includes('/dl/Game/game')
      )
    ).toBe(false);
    expect(merged.h.calls).toContain('revert:/dl/Game');
    await merged.h.runtime.dispose();
  });

  test("cancelling never removes the library's folder for the game", async () => {
    // A fresh download of an installed game, extracting over its folder.
    const h = harness({
      torrents: 'torbox',
      hold: { extract: Effect.runSync(Deferred.make<void>()) },
    });
    h.library.set(7, {
      appID: 7,
      name: 'Game',
      version: '0.9',
      cwd: '/dl/Game/game/Inner',
      launchExecutable: 'game.exe',
      capsuleImage: '',
      coverImage: '',
      storefront: 'steam',
      addonsource: 'addon',
    });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: magnet })
    );
    await h.until(id, (d) => d.status === 'extracting');
    expect(await h.pipeline((p) => p.cancel(id))).toBe(true);
    expect(
      h.calls.some(
        (call) => call.startsWith('remove:') && call.includes('/dl/Game/game')
      )
    ).toBe(false);
    await h.runtime.dispose();
  });

  test('a mismatched update keeps its backup; dismissing restores it', async () => {
    const h = harness({ setupVersion: '0.5' });
    h.library.set(7, {
      appID: 7,
      name: 'Game',
      version: '0.9',
      cwd: '/dl/Game',
      launchExecutable: 'game.exe',
      capsuleImage: '',
      coverImage: '',
      storefront: 'steam',
      addonsource: 'addon',
    });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct, update: { version: '1.0' } })
    );
    const failed = await h.until(id, (d) => d.status === 'error');
    expect(failed.error).toContain('Version mismatch');
    // Neither applied nor thrown away: a retry still has the old install.
    expect(h.calls).not.toContain('update');
    expect(h.calls.some((call) => call.startsWith('discard'))).toBe(false);
    await h.pipeline((p) => p.dismiss(id));
    expect(h.calls.at(-1)).toBe('revert:/dl/Game');
    expect(h.replaced).toEqual([true]);
    await h.runtime.dispose();
  });

  test('an update whose backup would not move back can only be dismissed', async () => {
    const h = harness({ setupVersion: '0.5', revertFails: true });
    h.library.set(7, {
      appID: 7,
      name: 'Game',
      version: '0.9',
      cwd: '/dl/Game',
      launchExecutable: 'game.exe',
      capsuleImage: '',
      coverImage: '',
      storefront: 'steam',
      addonsource: 'addon',
    });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct, update: { version: '1.0' } })
    );
    await h.until(id, (d) => d.status === 'error');
    // Giving up fails to restore the backup, so the record stays for it.
    await h.pipeline((p) => p.dismiss(id));
    expect(h.saved.get(id)?.error).toContain('old_files');
    // A retry whose setup succeeded would discard the old install.
    const refused = await h
      .pipeline((p) => p.retry(id))
      .catch((error: Error) => error);
    expect((refused as Error).message).toContain('Remove it');
    expect(h.calls.filter((call) => call.startsWith('setup'))).toHaveLength(1);
    expect(h.calls).not.toContain('discard:/dl/Game');
    // Nor may a cancel delete targets the first try already put back.
    expect(await h.pipeline((p) => p.cancel(id))).toBe(true);
    expect(h.calls.some((call) => call.startsWith('remove:'))).toBe(false);
    await h.runtime.dispose();
  });

  test('a half-staged update that will not revert keeps its backup', async () => {
    const h = harness({ stageFails: true, revertFails: true });
    h.library.set(7, {
      appID: 7,
      name: 'Game',
      version: '0.9',
      cwd: '/dl/Game',
      launchExecutable: 'game.exe',
      capsuleImage: '',
      coverImage: '',
      storefront: 'steam',
      addonsource: 'addon',
    });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct, update: { version: '1.0' } })
    );
    const parked = await h.until(id, (d) => d.error != null);
    expect(parked.error).toContain('old_files');
    // Setup never ran over the half-moved folder, and the backup is known.
    expect(h.calls.some((call) => call.startsWith('setup'))).toBe(false);
    expect(h.saved.get(id)?.staged).toBe('/dl/Game');
    await h.runtime.dispose();
  });

  test('failed redistributables retry without setting up again', async () => {
    const h = harness({ redistFails: true });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct })
    );
    await h.until(id, (d) => d.status === 'error');
    expect(h.saved.get(id)?.step).toBe('redistributables');
    await h.pipeline((p) => p.retry(id));
    await h.until(id, (d) => d.status === 'completed');
    expect(h.calls.filter((call) => call.startsWith('setup'))).toHaveLength(1);
    expect(h.calls.filter((call) => call === 'redist')).toHaveLength(2);
    await h.runtime.dispose();
  });

  test('a retry brings back a cleared card', async () => {
    const h = harness({ redistFails: true });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct })
    );
    await h.until(id, (d) => d.status === 'error');
    await h.runtime.runPromise(Effect.flatMap(Downloads, (d) => d.clear(id)));
    await h.pipeline((p) => p.retry(id));
    await h.until(id, (d) => d.status === 'completed');
    await h.runtime.dispose();
  });

  test('a retried setup cannot be dismissed from a stale list', async () => {
    const redist = Effect.runSync(Deferred.make<void>());
    const h = harness({ setupFails: 'addon crashed', hold: { redist } });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct })
    );
    await h.until(id, (d) => d.status === 'error');
    // The retry is now running; another client still lists it as failed.
    await h.pipeline((p) => p.retry(id));
    const refused = await h.pipeline((p) => Effect.flip(p.dismiss(id)));
    expect(refused.message).toContain('Only a failed setup');
    await Effect.runPromise(Deferred.succeed(redist, undefined));
    await h.runtime.dispose();
  });

  test('a direct download with no files fails instead of hanging', async () => {
    const h = harness();
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: { ...direct, files: [] } })
    );
    const failed = await h.until(id, (d) => d.status === 'error');
    expect(failed.error).toContain('no files');
    expect(h.calls.some((call) => call.startsWith('direct:'))).toBe(false);
    await h.runtime.dispose();
  });

  test('a step that fails to save leaves its inputs on disk', async () => {
    const h = harness({ torrents: 'torbox', saveFailsAt: 'setup' });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: magnet })
    );
    const failed = await h.until(id, (d) => d.status === 'error');
    expect(failed.error).toContain('disk full');
    // Extraction ran, but its archive stays: the saved step is still extract.
    expect(h.calls).toContain('extract:/dl/Game/game.zip');
    expect(h.calls.some((call) => call.startsWith('remove:'))).toBe(false);
    expect(h.saved.get(id)?.step).toBe('extract-zip');
    await h.runtime.dispose();
  });

  test('a transfer whose next save fails keeps its record and backup', async () => {
    const h = harness({ saveFailsAt: 'setup' });
    h.library.set(7, {
      appID: 7,
      name: 'Game',
      version: '0.9',
      cwd: '/dl/Game',
      launchExecutable: 'game.exe',
      capsuleImage: '',
      coverImage: '',
      storefront: 'steam',
      addonsource: 'addon',
    });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct, update: { version: '1.0' } })
    );
    await h.until(id, (d) => d.status === 'error');
    // Files are on disk and old ones staged: forgetting would strand both.
    expect(h.calls).toContain('stage:/dl/Game');
    await h.pipeline((p) => p.dismiss(id));
    expect(h.calls.at(-1)).toBe('revert:/dl/Game');
    await h.runtime.dispose();
  });

  test('a defect fails the card without its details and frees the game', async () => {
    const h = harness({ configDies: 'SQLITE_IOERR /home/me/ogi.sqlite' });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct })
    );
    const failed = await h.until(id, (d) => d.status === 'error');
    expect(failed.error).toBe('Game stopped on an unexpected error');
    expect(JSON.stringify(failed)).not.toContain('SQLITE');

    while (h.saved.size > 0) await Bun.sleep(1);
    const again = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct })
    );
    await h.until(again, (d) => d.status === 'completed');
    await h.runtime.dispose();
  });

  test('a store that dies forgetting a finished download does not revive it', async () => {
    const h = harness({
      removeDies: true,
      records: [
        {
          id: 'done',
          appID: 7,
          request: direct,
          path: '/dl/Game/',
          files: [{ link: 'https://cdn/game.zip', path: '/dl/Game/game.zip' }],
          step: 'download',
          retryCount: 0,
          updatedAt: 0,
        },
      ],
    });
    expect(await h.pipeline((p) => p.restart('done'))).toBe(true);
    await h.until('done', (d) => d.status === 'error');
    expect(h.library.has(7)).toBe(true);
    expect(await h.pipeline((p) => p.restart('done'))).toBe(false);
    expect(h.saved.get('done')?.step).toBe('setup');
    await h.runtime.dispose();
  });

  test('a failed setup is kept on disk and retries from setup', async () => {
    const h = harness({ setupFails: 'addon crashed' });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct })
    );
    const failed = await h.until(id, (d) => d.status === 'error');
    expect(failed.error).toContain('addon crashed');
    expect(h.saved.get(id)?.step).toBe('setup');

    await h.pipeline((p) => p.retry(id));
    await h.until(id, (d) => d.status === 'completed');
    // The retry does not download again.
    expect(h.calls.filter((call) => call.startsWith('direct'))).toHaveLength(1);
    expect(h.saved.size).toBe(0);
    await h.runtime.dispose();
  });

  test('restored records resume setups and park downloads', async () => {
    const base = {
      appID: 7,
      request: direct,
      path: '/dl/Game/',
      files: [{ link: 'https://cdn/game.zip', path: '/dl/Game/game.zip' }],
      retryCount: 0,
      updatedAt: 0,
    };
    const h = harness({
      records: [
        { ...base, id: 'mid-setup', step: 'setup' },
        { ...base, id: 'mid-download', appID: 8, step: 'download' },
      ],
    });
    await h.until('mid-setup', (d) => d.status === 'completed');
    const parked = await h.until('mid-download', (d) => d.status === 'paused');
    expect(parked.name).toBe('Game');
    expect(h.calls).not.toContain('direct:/dl/Game/game.zip');

    // Resuming a parked download restarts its engine.
    expect(await h.pipeline((p) => p.restart('mid-download'))).toBe(true);
    await h.until('mid-download', (d) => d.status === 'completed');
    await h.runtime.dispose();
  });

  test('a failed raw download drops its part files, not its targets', async () => {
    const h = harness({
      engine: { _tag: 'Failed', error: 'HTTP 500', retryable: true },
    });
    const raw = await h.pipeline((p) =>
      p.enqueueFiles({
        name: 'Patch',
        addonSource: 'addon',
        files: [{ link: 'https://cdn/patch.bin', path: '/dl/patch.bin' }],
      })
    );
    expect((await Effect.runPromise(raw.done))._tag).toBe('Failed');
    expect(h.calls).toContain('discard:/dl/patch.bin');
    expect(h.calls.some((call) => call.startsWith('remove:'))).toBe(false);
    await h.runtime.dispose();
  });

  test('a dead link fails for good, dropping only its part files', async () => {
    const h = harness({
      engine: { _tag: 'Failed', error: 'HTTP 404', retryable: false },
    });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct })
    );
    const card = await h.until(id, (d) => d.status === 'error');
    expect(card.error).toBe('HTTP 404');
    // A file already at the target was never the engine's to delete.
    expect(h.calls).toContain('discard:/dl/Game/game.zip');
    expect(h.calls.some((call) => call.startsWith('remove:'))).toBe(false);
    expect(h.saved.size).toBe(0);
    await h.runtime.dispose();
  });

  test('a local torrent failing for good removes only what it wrote', async () => {
    const h = harness({
      engine: {
        _tag: 'Failed',
        error: 'bad torrent',
        retryable: false,
        entries: ['Game.v1.0-GROUP'],
      },
    });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: magnet })
    );
    await h.until(id, (d) => d.status === 'error');
    const release = h.calls.indexOf('release:/dl/Game/');
    expect(release).toBeGreaterThan(-1);
    expect(release).toBeLessThan(
      h.calls.indexOf('remove:/dl/Game/Game.v1.0-GROUP')
    );
    expect(h.calls).not.toContain('remove:/dl/Game/');
    expect(h.saved.size).toBe(0);
    await h.runtime.dispose();

    // One that never started (a .torrent 404) wrote nothing to remove.
    const unstarted = harness({
      engine: { _tag: 'Failed', error: 'HTTP 404', retryable: false },
    });
    const again = await unstarted.pipeline((p) =>
      p.enqueue({ appID: 7, request: magnet })
    );
    await unstarted.until(again, (d) => d.status === 'error');
    expect(unstarted.calls.some((call) => call.startsWith('remove:'))).toBe(
      false
    );
    expect(unstarted.saved.size).toBe(0);
    await unstarted.runtime.dispose();
  });

  test('a torrent that will not start fails for good without deleting', async () => {
    const h = harness({ torrentRefuses: 'already downloading' });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: magnet })
    );
    const card = await h.until(id, (d) => d.status === 'error');
    expect(card.error).toContain('already downloading');
    expect(h.calls.some((call) => call.startsWith('remove:'))).toBe(false);
    expect(h.saved.size).toBe(0);
    await h.runtime.dispose();
  });

  test('queued cards show their place in the lane', async () => {
    const h = harness({ engine: 'hold' });
    const first = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct })
    );
    await h.until(first, (d) => d.status === 'downloading');
    const second = await h.pipeline((p) =>
      p.enqueue({ appID: 8, request: direct })
    );
    await h.until(second, (d) => d.queuePosition === 2);
    const raw = await h.pipeline((p) =>
      p.enqueueFiles({
        name: 'Patch',
        addonSource: 'addon',
        files: [{ link: 'https://cdn/patch.bin', path: '/dl/patch.bin' }],
      })
    );
    expect(raw.queuePosition).toBe(3);
    expect((await h.until(first, () => true)).queuePosition).toBe(1);
    await h.pipeline((p) => p.cancel(second));
    await h.until(raw.id, (d) => d.queuePosition === 2);
    await h.runtime.dispose();
  });

  test("a parked local torrent's client lets go before its files go", async () => {
    const h = harness({
      engine: {
        _tag: 'Failed',
        error: 'tracker gone',
        retryable: true,
        entries: ['Game.v1.0-GROUP'],
      },
    });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: magnet })
    );
    await h.until(id, (d) => d.status === 'paused');
    expect(await h.pipeline((p) => p.cancel(id))).toBe(true);
    const release = h.calls.indexOf('release:/dl/Game/');
    expect(release).toBeGreaterThan(-1);
    expect(release).toBeLessThan(
      h.calls.indexOf('remove:/dl/Game/Game.v1.0-GROUP')
    );
    await h.runtime.dispose();
  });

  test('cancelling a local torrent removes only what it wrote', async () => {
    // Another game with the same name may share the folder.
    const h = harness({ engine: 'hold', cancelEntries: ['Game.v1.0-GROUP'] });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: magnet })
    );
    while (!h.calls.some((call) => call.startsWith('torrent:')))
      await Bun.sleep(1);
    expect(await h.pipeline((p) => p.cancel(id))).toBe(true);
    expect(h.calls).toContain('remove:/dl/Game/Game.v1.0-GROUP');
    expect(h.calls).not.toContain('remove:/dl/Game/');
    expect(h.saved.size).toBe(0);
    await h.runtime.dispose();

    // One that reports nothing written leaves the folder alone.
    const silent = harness({ engine: 'hold' });
    const again = await silent.pipeline((p) =>
      p.enqueue({ appID: 7, request: magnet })
    );
    while (!silent.calls.some((call) => call.startsWith('torrent:')))
      await Bun.sleep(1);
    expect(await silent.pipeline((p) => p.cancel(again))).toBe(true);
    expect(silent.calls.some((call) => call.startsWith('remove:'))).toBe(false);
    await silent.runtime.dispose();
  });

  test('a failed transfer parks with its files; only cancel removes them', async () => {
    for (const update of [false, true]) {
      const h = harness({
        engine: {
          _tag: 'Failed',
          error: 'tracker gone',
          retryable: true,
          entries: ['Game.v1.0-GROUP'],
        },
      });
      if (update)
        h.library.set(7, {
          appID: 7,
          name: 'Game',
          version: '0.9',
          cwd: '/dl/Game',
          launchExecutable: 'game.exe',
          capsuleImage: '',
          coverImage: '',
          storefront: 'steam',
          addonsource: 'addon',
        });
      const id = await h.pipeline((p) =>
        p.enqueue({
          appID: 7,
          request: magnet,
          ...(update && { update: { version: '1.0' } }),
        })
      );
      const parked = await h.until(id, (d) => d.status === 'paused');
      expect(parked.error).toContain('tracker gone');
      expect(h.calls.some((call) => call.startsWith('remove:'))).toBe(false);
      expect(h.saved.get(id)?.files).toHaveLength(1);
      expect(h.saved.get(id)?.error).toBeUndefined();

      expect(await h.pipeline((p) => p.cancel(id))).toBe(true);
      // An update's entries may be the installed game's; they stay.
      expect(h.calls.includes('remove:/dl/Game/Game.v1.0-GROUP')).toBe(!update);
      expect(h.saved.size).toBe(0);
      await h.runtime.dispose();
    }
  });

  test('cancel stops the engine, deletes the files and the record', async () => {
    const h = harness({ engine: 'hold' });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct })
    );
    await h.until(id, (d) => d.status === 'downloading');
    expect(await h.pipeline((p) => p.cancel(id))).toBe(true);
    expect(h.calls).toContain('cancel:engine-1');
    expect(h.calls).toContain('remove:/dl/Game/game.zip');
    expect(h.saved.size).toBe(0);
    await h.runtime.dispose();
  });

  test('a cancelled direct update keeps existing targets before staging', async () => {
    const h = harness({ engine: 'hold' });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct, update: { version: '1.0' } })
    );
    await h.until(id, (d) => d.status === 'downloading');
    expect(await h.pipeline((p) => p.cancel(id))).toBe(true);
    expect(h.calls).toContain('cancel:engine-1');
    expect(h.calls.some((call) => call.startsWith('remove:'))).toBe(false);
    // The installed targets stay; only the engine's partials go.
    expect(h.calls).toContain('discard:/dl/Game/game.zip');
    expect(h.saved.size).toBe(0);
    await h.runtime.dispose();
  });

  test('cancelling a failed update puts back a game file it replaced', async () => {
    const h = harness({ setupVersion: '0.5' });
    h.library.set(7, {
      appID: 7,
      name: 'Game',
      version: '0.9',
      cwd: '/dl/Game',
      launchExecutable: 'game.zip',
      capsuleImage: '',
      coverImage: '',
      storefront: 'steam',
      addonsource: 'addon',
    });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct, update: { version: '1.0' } })
    );
    await h.until(id, (d) => d.status === 'error');
    expect(h.saved.get(id)?.files[0]?.original).toBe(
      `/dl/Game/.ogi-old-${id}-0`
    );
    expect(await h.pipeline((p) => p.cancel(id))).toBe(true);
    // The new file goes before the original returns, never after.
    expect(h.calls.slice(-3)).toEqual([
      'remove:/dl/Game/game.zip',
      'discard:/dl/Game/game.zip',
      'revert:/dl/Game',
    ]);
    await h.runtime.dispose();
  });

  test('an update cut off after its setup is applied, never set up again', async () => {
    const record: DownloadRecord = {
      id: 'cut',
      appID: 7,
      request: direct,
      update: { version: '1.0' },
      path: '/dl/Game/',
      files: [{ link: 'https://cdn/game.zip', path: '/dl/Game/game.zip' }],
      step: 'apply',
      staged: '/dl/Game',
      applying: {
        version: '1.0',
        cwd: '/dl/Game',
        launchExecutable: 'game.exe',
      },
      retryCount: 0,
      updatedAt: 0,
    };
    const h = harness({ records: [record] });
    await h.until('cut', (d) => d.status === 'completed');
    expect(h.calls).toEqual(['update', 'discard:/dl/Game']);
    await h.runtime.dispose();

    // The library already has the new version, so giving up on a record that
    // only had its backup left to delete must not bring the old files back.
    const over = harness({
      records: [{ ...record, step: 'dispose', error: 'disk full' }],
    });
    await over.pipeline((p) => p.dismiss('cut'));
    expect(over.calls).toEqual(['discard:/dl/Game']);
    expect(over.saved.size).toBe(0);
    await over.runtime.dispose();
  });

  test('cancelling a local-torrent update keeps the installed game', async () => {
    const h = harness({ engine: 'hold' });
    h.library.set(7, {
      appID: 7,
      name: 'Game',
      version: '0.9',
      cwd: '/dl/Game',
      launchExecutable: 'game.exe',
      capsuleImage: '',
      coverImage: '',
      storefront: 'steam',
      addonsource: 'addon',
    });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: magnet, update: { version: '1.0' } })
    );
    while (!h.calls.some((call) => call.startsWith('torrent:')))
      await Bun.sleep(1);
    expect(await h.pipeline((p) => p.cancel(id))).toBe(true);
    // Only the update's own folder goes, once the client let go of it.
    expect(h.calls.filter((call) => call.startsWith('remove:'))).toEqual([
      `remove:/dl/Game/update-${id}`,
    ]);
    expect(h.calls.indexOf(`release:/dl/Game/update-${id}`)).toBeLessThan(
      h.calls.indexOf(`remove:/dl/Game/update-${id}`)
    );
    expect(h.calls).toContain(`release:/dl/Game/update-${id}`);
    await h.runtime.dispose();
  });

  test('transfers run one at a time; the next waits as queued', async () => {
    const h = harness({ engine: 'hold' });
    const first = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct })
    );
    const second = await h.pipeline((p) =>
      p.enqueue({ appID: 8, request: direct })
    );
    await h.until(first, (d) => d.status === 'downloading');
    await h.until(second, (d) => d.status === 'queued');
    expect(h.calls.filter((call) => call.startsWith('direct'))).toHaveLength(1);
    await Effect.runPromise(Deferred.succeed(h.release, { _tag: 'Completed' }));
    await h.until(second, (d) => d.status === 'completed');
    expect(h.calls.filter((call) => call.startsWith('direct'))).toHaveLength(2);
    await h.runtime.dispose();
  });

  test('a second download of the same game is refused', async () => {
    const h = harness({ engine: 'hold' });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct })
    );
    const again = await h
      .pipeline((p) => p.enqueue({ appID: 7, request: direct }))
      .catch((error: Error) => error);
    expect((again as Error).message).toContain('already downloading');
    expect(h.calls.filter((call) => call.startsWith('direct'))).toHaveLength(1);
    await h.pipeline((p) => p.cancel(id));
    await h.runtime.dispose();
  });

  test('the backup folder is saved before old files move', async () => {
    const h = harness();
    h.library.set(7, {
      appID: 7,
      name: 'Game',
      version: '0.9',
      cwd: '/dl/Game',
      launchExecutable: 'game.exe',
      capsuleImage: '',
      coverImage: '',
      storefront: 'steam',
      addonsource: 'addon',
    });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct, update: { version: '1.0' } })
    );
    await h.until(id, (d) => d.status === 'completed');
    // When files moved, the saved record already pointed at the backup.
    expect(h.stagedAtMove).toEqual([['/dl/Game']]);
    await h.runtime.dispose();
  });

  test('a crash mid-staging restores the old files and goes on without downloading', async () => {
    const h = harness({
      records: [
        {
          id: 'mid-stage',
          appID: 7,
          request: direct,
          update: { version: '1.0' },
          path: '/dl/Game/',
          files: [{ link: 'https://cdn/game.zip', path: '/dl/Game/game.zip' }],
          step: 'download',
          staged: '/dl/Game',
          retryCount: 0,
          updatedAt: 0,
        },
      ],
    });
    h.library.set(7, {
      appID: 7,
      name: 'Game',
      version: '0.9',
      cwd: '/dl/Game',
      launchExecutable: 'game.exe',
      capsuleImage: '',
      coverImage: '',
      storefront: 'steam',
      addonsource: 'addon',
    });
    await h.until('mid-stage', (d) => d.status === 'completed');
    expect(h.calls.some((call) => call.startsWith('direct'))).toBe(false);
    // Half-moved files go back first, then staging runs again.
    expect(h.calls.slice(0, 2)).toEqual(['revert:/dl/Game', 'stage:/dl/Game']);
    // Anything in the way is still the installed game's.
    expect(h.replaced).toEqual([false]);
    await h.runtime.dispose();
  });

  test('a running addon setup cannot be cancelled', async () => {
    const hold = Effect.runSync(Deferred.make<void>());
    const h = harness({ hold: { setup: hold } });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct })
    );
    await h.until(id, (d) => d.status === 'setting-up');
    const refused = await h
      .pipeline((p) => p.cancel(id))
      .catch((error: Error) => error);
    expect((refused as Error).message).toContain('cannot be cancelled');
    expect(h.calls.some((call) => call.startsWith('remove:'))).toBe(false);
    await Effect.runPromise(Deferred.succeed(hold, undefined));
    await h.until(id, (d) => d.status === 'completed');
    await h.runtime.dispose();
  });

  test('cancelling redistributables keeps the installed game', async () => {
    const hold = Effect.runSync(Deferred.make<void>());
    const h = harness({ hold: { redist: hold } });
    const id = await h.pipeline((p) =>
      p.enqueue({ appID: 7, request: direct })
    );
    while (h.saved.get(id)?.step !== 'redistributables') await Bun.sleep(1);
    expect(await h.pipeline((p) => p.cancel(id))).toBe(true);
    expect(h.calls.some((call) => call.startsWith('remove:'))).toBe(false);
    expect(h.library.has(7)).toBe(true);
    await h.runtime.dispose();
  });
});
