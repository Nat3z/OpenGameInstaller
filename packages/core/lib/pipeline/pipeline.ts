import type {
  LibraryInfo,
  SearchResult,
  SetupCommandData,
} from '@ogi-sdk/connect';
import { DownloadError, formatError, GameNotFound } from '@ogi-sdk/errors';
import {
  type DownloadStatus,
  DownloadsGroup,
  type FailedSetup,
} from '@ogi-sdk/protocol';
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Either,
  Exit,
  FiberMap,
  Layer,
  type Scope,
  Stream,
  SubscriptionRef,
} from 'effect';
import {
  controlEngine,
  DownloadControl,
  Downloads,
} from '../downloads/downloads';
import { Events } from '../events/events';
import { Library } from '../library/library';
import { type Implementation, implement } from '../server/router';
import {
  AddonCalls,
  type ArchiveKind,
  Debrid,
  type DebridService,
  type DownloadRecord,
  type DownloadRequest,
  DownloadStore,
  type EngineOutcome,
  Engines,
  type FileJob,
  Installer,
  PipelineConfig,
  type PipelineStep,
  SetupFiles,
  SleepLock,
  type StartedDownload,
} from './adapters';
import {
  dedupeNames,
  downloadPath,
  folderOf,
  nameOf,
  sanitizeSegment,
} from './paths';

/**
 * The download pipeline: resolve → download → extract → addon setup →
 * library. One fiber per download. Each step is saved to the `DownloadStore`
 * before it runs, so a restart (or a crash) resumes from that step instead of
 * starting over, and a failure after the files are on disk becomes a failed
 * setup that `retry` picks back up.
 *
 * This replaces the renderer's DownloadManager, `lib/downloads/*`,
 * `lib/setup/*` and `lib/recovery/*`.
 */
export type PipelineShape = {
  readonly enqueue: (input: {
    readonly appID: number;
    readonly request: DownloadRequest;
    readonly update?: { readonly version: string };
  }) => Effect.Effect<string, DownloadError>;
  readonly retry: (id: string) => Effect.Effect<void, DownloadError>;
  /** Forgets a failed setup; refuses one that isn't failed (retried since). */
  readonly dismiss: (id: string) => Effect.Effect<void, DownloadError>;
  /** Restarts a download whose engine is gone (paused across a restart). */
  readonly restart: (id: string) => Effect.Effect<boolean>;
  /**
   * Stops a download for good and deletes what it wrote. Fails while the
   * addon's setup runs (it can't be stopped from core).
   */
  readonly cancel: (id: string) => Effect.Effect<boolean, DownloadError>;
  /**
   * An addon's raw files (`addon.download()`): one card, queued behind the
   * same one-transfer lane as every download, with no setup and no record
   * (there is nothing to resume into). `done` is how the transfer ended.
   */
  readonly enqueueFiles: (input: {
    readonly name: string;
    readonly addonSource: string;
    readonly appID?: number;
    readonly capsuleImage?: string;
    readonly coverImage?: string;
    readonly files: readonly FileJob[];
  }) => Effect.Effect<{
    readonly id: string;
    /** Its place in the transfer lane (1: transferring now). */
    readonly queuePosition: number;
    readonly done: Effect.Effect<EngineOutcome>;
  }>;
  readonly failedSetups: Effect.Effect<
    { snapshot: FailedSetup[]; updates: Stream.Stream<FailedSetup[]> },
    never,
    Scope.Scope
  >;
};

export class Pipeline extends Context.Tag('@ogi-sdk/core/Pipeline')<
  Pipeline,
  PipelineShape
>() {}

/** Statuses that keep the machine awake. */
const BUSY: ReadonlySet<DownloadStatus> = new Set<DownloadStatus>([
  'resolving',
  'queued',
  'downloading',
  'merging',
  'extracting',
  'setting-up',
  'installing-redistributables',
]);

export type PipelineServices =
  | Downloads
  | Events
  | Library
  | Engines
  | Debrid
  | PipelineConfig
  | SetupFiles
  | AddonCalls
  | Installer
  | DownloadStore
  | SleepLock;

const newId = (): string => Math.random().toString(36).slice(2, 12);

/** What a non-RAR archive's extraction folder drops from its name. */
const ARCHIVE_SUFFIX =
  /\.(?:zip|7z(?:\.0*1)?|tar(?:\.(?:gz|xz|bz2))?|tgz|txz|tbz2)$/i;

/** A whole download that is just one 7z or tar (debrid unpacks the rest). */
const PAYLOAD: Record<'7z' | 'tar', RegExp> = {
  '7z': /\.7z(?:\.\d{3})?$/i,
  tar: /\.(?:tar(?:\.(?:gz|xz|bz2))?|tgz|txz|tbz2)$/i,
};

/**
 * One name for every volume of a split archive (`a.7z.002` → `a.7z`). Base
 * names only: a record's files share one folder, and the host's resolved
 * archive path may use other separators than the record's.
 */
const volumeKey = (path: string): string =>
  nameOf(path)
    .replace(/\.(?:part\d+\.rar|r\d{2,3}|rar)$/i, '.rar')
    .replace(/\.7z(?:\.\d{3})?$/i, '.7z')
    .replace(/\.(?:z\d{2}|zip)$/i, '.zip');

/** The downloaded volumes of the archive extraction started from. */
const volumesOf = (record: DownloadRecord, archive: string): string[] => [
  archive,
  ...record.files
    .map((file) => file.path)
    .filter(
      (path) =>
        volumeKey(path) === volumeKey(archive) &&
        nameOf(path) !== nameOf(archive)
    ),
];

const archiveOf = (step: PipelineStep): ArchiveKind | undefined =>
  step.startsWith('extract-')
    ? (step.slice('extract-'.length) as ArchiveKind)
    : undefined;

const failure = (id: string, message: string): DownloadError =>
  new DownloadError({ message, downloadId: id });

const isTorrentType = (type: string): type is 'torrent' | 'magnet' =>
  type === 'torrent' || type === 'magnet';

/** True when bytes come from a local torrent client, not HTTP. */
const isLocalTorrent = (record: DownloadRecord): boolean =>
  !record.debrid && isTorrentType(record.request.downloadType);

/** The folder inside the game's that a staged torrent update saves into. */
const updateFolder = (id: string): string => `update-${id}`;

/**
 * That folder, when `record` has one. Nothing else writes there, so unlike
 * the game's folder it is the download's to delete.
 */
const ownFolder = (record: DownloadRecord): string | undefined => {
  const path = record.files[0]?.path ?? '';
  return isLocalTorrent(record) && nameOf(path) === updateFolder(record.id)
    ? folderOf(path)
    : undefined;
};

/**
 * Where an update's files keep the installed ones they replace. Unchanged
 * when it needs none, or (a resumed record) already names them.
 */
const withOriginals = (record: DownloadRecord): DownloadRecord =>
  record.update &&
  !isLocalTorrent(record) &&
  record.files.some((file) => !file.original)
    ? {
        ...record,
        files: record.files.map((file, index) => ({
          ...file,
          original: `${folderOf(file.path)}/.ogi-old-${record.id}-${index}`,
        })),
      }
    : record;

const originalsOf = (record: DownloadRecord): string[] =>
  record.files.flatMap((file) => file.original ?? []);

const toFailed = (record: DownloadRecord): FailedSetup => ({
  id: record.id,
  name: record.request.name,
  appID: record.appID,
  error: record.error ?? '',
  retryCount: record.retryCount,
  timestamp: record.updatedAt,
});

export const PipelineLive: Layer.Layer<Pipeline, never, PipelineServices> =
  Layer.scoped(
    Pipeline,
    Effect.gen(function* () {
      const context = yield* Effect.context<PipelineServices>();
      const downloads = yield* Downloads;
      const events = yield* Events;
      const store = yield* DownloadStore;
      const engines = yield* Engines;
      const files = yield* SetupFiles;
      const library = yield* Library;
      const fibers = yield* FiberMap.make<string>();
      // Runs before the fibers are interrupted: a shutdown leaves engines to
      // their own finalizers, which keep partial files for the next start.
      let closing = false;
      yield* Effect.addFinalizer(() => Effect.sync(() => (closing = true)));
      const records = new Map<string, DownloadRecord>();
      /** What each record looked like at its last successful save. */
      const persisted = new Map<string, DownloadRecord>();
      const failed = yield* SubscriptionRef.make<FailedSetup[]>([]);

      const notify = (
        level: 'info' | 'success' | 'warning' | 'error',
        message: string
      ) =>
        events.publish({ _tag: 'Notification', id: newId(), level, message });

      const refreshFailed = Effect.suspend(() =>
        SubscriptionRef.set(
          failed,
          [...records.values()]
            .filter((record) => record.error !== undefined)
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .map(toFailed)
        )
      );

      /**
       * Persists a record. Memory takes the new state first, even if the write
       * then fails: a failure handler must still know a transfer finished or
       * files were staged. A failed save fails the step, so nothing after it
       * (an archive delete, say) runs on its account.
       */
      const save = (record: DownloadRecord) =>
        Effect.suspend(() => {
          const stamped = { ...record, updatedAt: Date.now() };
          records.set(record.id, stamped);
          return store.save(stamped).pipe(
            Effect.tap(() =>
              Effect.sync(() => persisted.set(record.id, stamped))
            ),
            Effect.as(stamped)
          );
        }).pipe(Effect.tap(() => refreshFailed));

      const forget = (id: string) =>
        Effect.suspend(() => {
          records.delete(id);
          persisted.delete(id);
          return store.remove(id);
        }).pipe(Effect.zipRight(refreshFailed));

      const log = (id: string, ...lines: string[]) => downloads.log(id, lines);

      /** Puts the record's metadata and `status` on its card. */
      const show = (record: DownloadRecord, status: DownloadStatus) =>
        downloads.report(record.id, {
          status,
          name: record.request.name,
          appID: record.appID,
          addonSource: record.request.addonSource,
          capsuleImage: record.request.capsuleImage,
          coverImage: record.request.coverImage,
          isUpdate: record.update !== undefined,
          debrid: record.debrid,
          path: record.path || undefined,
          error: null,
        });

      // ---- resolve: a search result becomes file jobs ------------------------

      const debrided = (
        record: DownloadRecord,
        service: DebridService,
        request: SearchResult & { downloadType: 'torrent' | 'magnet' },
        folder: string
      ) =>
        Effect.gen(function* () {
          yield* show({ ...record, debrid: service }, 'resolving');
          yield* log(record.id, `Sending to ${service}...`);
          const result = yield* (yield* Debrid)
            .resolve(
              service,
              request.downloadType,
              request.downloadURL,
              request.name
            )
            .pipe(
              Effect.mapError((error) => failure(record.id, error.message))
            );
          const names = result.zipped
            ? [`${sanitizeSegment(request.filename || request.name)}.zip`]
            : dedupeNames(
                result.files.map((file) => sanitizeSegment(file.name))
              );
          const jobs: FileJob[] = result.files.map((file, index) => ({
            link: file.link,
            path: `${folder}${names[index]}`,
            // Debrid hosts throttle parallel chunks on one link.
            headers: { 'OGI-Parallel-Limit': '1' },
          }));
          return { ...record, debrid: service, files: jobs, path: folder };
        });

      const resolve = (record: DownloadRecord) =>
        Effect.gen(function* () {
          const settings = yield* (yield* PipelineConfig).get;
          let request: SearchResult = record.request;
          if (request.downloadType === 'request') {
            yield* show(record, 'resolving');
            request = yield* (yield* AddonCalls)
              .requestDownload(
                record.request.addonSource,
                record.appID,
                record.request
              )
              .pipe(
                Effect.mapError((error) => failure(record.id, error.message))
              );
          }
          const folder = downloadPath(
            settings.downloadRoot,
            record.request.name
          );
          // The resolved result replaces the request, keeping display fields.
          const resolved = {
            ...record,
            request: {
              ...record.request,
              ...request,
              name: record.request.name,
            },
          };
          switch (request.downloadType) {
            case 'direct':
              // Nothing to fetch would start an engine that never finishes.
              if (!request.files?.length)
                return yield* failure(
                  record.id,
                  'The addon returned a download with no files.'
                );
              return {
                ...resolved,
                path: folder,
                files: request.files.map((file) => ({
                  link: file.downloadURL,
                  path: downloadPath(
                    settings.downloadRoot,
                    record.request.name,
                    file.name
                  ),
                  headers: file.headers,
                })),
              };
            case 'torrent':
            case 'magnet':
              if (settings.torrents === 'disable')
                return yield* failure(
                  record.id,
                  'Torrenting is disabled in the settings.'
                );
              if (settings.torrents === 'local')
                return {
                  ...resolved,
                  path: folder,
                  files: [
                    {
                      link: request.downloadURL,
                      // A client writes as it goes, and the torrent may name
                      // its files like the installed game's. An in-place
                      // update means to write over them.
                      path:
                        record.update &&
                        resolved.request.clearOldFilesBeforeUpdate !== false
                          ? `${folder}${updateFolder(record.id)}/`
                          : folder,
                    },
                  ],
                };
              return yield* debrided(
                resolved,
                settings.torrents,
                request,
                folder
              );
            case 'empty':
              return { ...resolved, path: folder, step: 'setup' as const };
            default:
              return yield* failure(
                record.id,
                `Unsupported download type: ${request.downloadType}`
              );
          }
        });

      // ---- download ----------------------------------------------------------

      // ---- the transfer lane ---------------------------------------------------
      // One transfer at a time, like the old download queue; the rest wait
      // as queued, first come first served, each card showing its place.
      // Later steps (extract, setup) run alongside.

      type Turn = { readonly id: string; readonly go: Deferred.Deferred<void> };
      const waiting: Turn[] = [];
      let holder: Turn | undefined;
      /** Where a card joining now would be (1: transferring now). */
      const nextPosition = (): number =>
        holder || waiting.length ? waiting.length + 2 : 1;
      const showPlaces = Effect.suspend(() =>
        Effect.forEach(
          [...(holder ? [holder] : []), ...waiting],
          (turn, index) =>
            downloads.report(turn.id, {
              queuePosition: index + (holder ? 1 : 2),
            }),
          { discard: true }
        )
      );
      const advance = Effect.suspend(() => {
        if (!holder) {
          holder = waiting.shift();
          if (holder) Deferred.unsafeDone(holder.go, Exit.void);
        }
        return showPlaces;
      });
      const leave = (turn: Turn) =>
        Effect.suspend(() => {
          const index = waiting.indexOf(turn);
          if (index >= 0) waiting.splice(index, 1);
          if (holder === turn) holder = undefined;
          return advance;
        });
      /** Runs `effect` once card `id` has the lane. */
      const inLane = <A, E, R>(id: string, effect: Effect.Effect<A, E, R>) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const turn: Turn = { id, go: yield* Deferred.make<void>() };
            waiting.push(turn);
            yield* advance;
            return yield* restore(
              Deferred.await(turn.go).pipe(Effect.zipRight(effect))
            ).pipe(Effect.ensuring(leave(turn)));
          })
        );

      const download = (record: DownloadRecord) =>
        Effect.gen(function* () {
          yield* show(record, 'queued');
          return yield* inLane(record.id, transfer(record));
        });

      const transfer = (record: DownloadRecord) =>
        transferOn(
          record.id,
          isLocalTorrent(record)
            ? engines.torrent(
                record.request.downloadType as 'torrent' | 'magnet',
                record.files[0]?.link ?? '',
                ownFolder(record) ?? record.path
              )
            : engines.direct(record.files, record.part)
        );

      /**
       * Starts an engine for card `id` and waits for it to end. A shutdown
       * leaves a `resumable` engine to its own finalizer (it keeps its part
       * files for the next start); any other interrupt cancels it. One that
       * will not start (a bad magnet, a path outside the roots) fails for
       * good, having written nothing.
       */
      const transferOn = (
        id: string,
        start: Effect.Effect<StartedDownload, DownloadError>,
        resumable = true
      ) =>
        // Starting, aliasing and arming the cancel can't be interrupted
        // apart: a cancel during the handshake would otherwise leave an
        // engine nobody can find. It lands once the wait begins, which
        // stops the engine.
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const attempt = yield* Effect.either(start);
            if (attempt._tag === 'Left') {
              const failed: EngineOutcome = {
                _tag: 'Failed',
                error: attempt.left.message,
                retryable: false,
              };
              return failed;
            }
            const started = attempt.right;
            // From here the engine's progress shows on this card.
            yield* downloads.alias(started.id, id);
            return yield* restore(started.done).pipe(
              Effect.onInterrupt(() =>
                Effect.suspend(() =>
                  closing && resumable
                    ? Effect.void
                    : engines.cancel(started.id).pipe(
                        Effect.zipRight(started.done),
                        // What a cancelled local torrent wrote, for `cancel`.
                        Effect.map((outcome) => {
                          const record = records.get(id);
                          if (record && outcome.entries?.length)
                            records.set(id, {
                              ...record,
                              contents: outcome.entries,
                            });
                        })
                      )
                )
              )
            );
          })
        );

      /** Cards of `enqueueFiles` downloads still running. */
      const rawFiles = new Set<string>();

      /**
       * What a local torrent wrote, like a failed one: only the `contents` it
       * reported, never its folder (another card's may share it), and none
       * of an update's: an in-place one's may be the installed game's, and
       * `settle` removes a folder of its own whole.
       */
      const torrentEntries = (record: DownloadRecord): string[] => {
        const folder = folderOf(record.files[0]?.path ?? '');
        return record.update
          ? []
          : (record.contents ?? []).map((entry) => `${folder}/${entry}`);
      };

      /**
       * Deletes what a download that is over wrote, puts an update's old
       * files back and forgets the record (see `settle`). A local torrent's
       * client lets go of its folder first, so nothing deletes under it.
       */
      const discardWritten = (latest: DownloadRecord) =>
        Effect.gen(function* () {
          const installed = yield* installedFolders(latest);
          // While an update is pending its targets may still be the installed
          // files. The engine owns its partials. After setup the game itself
          // is installed and cancellation only stops redistributables. An
          // earlier restore may have put the installed files back already.
          const preserveFiles =
            latest.unrestored ||
            latest.step === 'redistributables' ||
            latest.step === 'dispose' ||
            (latest.update && latest.step === 'download' && !latest.staged);
          const owned = preserveFiles
            ? []
            : [
                ...(isLocalTorrent(latest)
                  ? torrentEntries(latest)
                  : latest.files
                      // An older record's update kept no originals: its
                      // targets may be all that is left of a game file.
                      .filter((file) => !latest.update || file.original)
                      .map((file) => file.path)),
                ...(latest.extracted ? [latest.extracted] : []),
              ].filter((path) => !holdsInstall(path, latest, installed));
          const folder = latest.files[0]?.path;
          if (isLocalTorrent(latest) && folder) yield* engines.release(folder);
          if (owned.length > 0) yield* files.remove(owned).pipe(Effect.ignore);
          // Its partials go even when the targets stay (a pending update).
          if (latest.step === 'download' && !isLocalTorrent(latest))
            yield* engines.discard(latest.files);
          yield* settle(latest);
        });

      // ---- after the download: where the content really is --------------------

      const afterDownload = (downloaded: DownloadRecord) =>
        Effect.gen(function* () {
          // Before extraction, while the folder holds only old files and this
          // download: staging later would move the new content aside too.
          // The backup folder is saved *before* anything moves, so a crash
          // mid-move still knows where to restore from (reverting a folder
          // with no `old_files` does nothing).
          const intended = stagingFolder(downloaded);
          if (intended) yield* save({ ...downloaded, staged: intended });
          const record = {
            ...downloaded,
            staged: yield* stageOldFiles(downloaded),
          };
          if (record.debrid === 'torbox' || record.debrid === 'premiumize')
            return { ...record, step: 'extract-zip' as const };
          // Debrid hands back the torrent's own files, often archives. A RAR
          // anywhere is the payload (scene releases carry .nfo/.sfv beside
          // it); a 7z or tar only when it is all that was downloaded, since
          // an unpacked game may ship one of its own.
          if (record.debrid === 'realdebrid' || record.debrid === 'alldebrid') {
            const rar = yield* files
              .findArchive(folderOf(record.path), 'rar')
              .pipe(Effect.orElseSucceed(() => null));
            if (rar) return { ...record, step: 'extract-rar' as const };
            for (const kind of ['7z', 'tar'] as const)
              if (
                record.files.length > 0 &&
                record.files.every((file) =>
                  PAYLOAD[kind].test(nameOf(file.path))
                )
              )
                return { ...record, step: `extract-${kind}` as const };
          }
          // Torrents land in a wrapper folder; hand the addon the real root.
          // An update's folder also holds `old_files`, so the descent starts
          // from what the torrent wrote.
          const own = ownFolder(record);
          const folder = own ?? folderOf(record.path);
          const [only, ...more] = own ? [] : (record.contents ?? []);
          const path = isLocalTorrent(record)
            ? `${yield* files.contentRoot(only && !more.length ? `${folder}/${only}` : folder).pipe(Effect.orElseSucceed(() => folder))}/`
            : record.path;
          return { ...record, path, step: 'setup' as const };
        });

      const extract = (record: DownloadRecord, kind: ArchiveKind) =>
        Effect.gen(function* () {
          const archive =
            (yield* files
              .findArchive(folderOf(record.path), kind)
              .pipe(Effect.orElseSucceed(() => null))) ?? record.files[0]?.path;
          if (!archive)
            return yield* failure(record.id, `No ${kind} archive to extract`);
          yield* show(record, 'extracting');
          yield* log(record.id, `Extracting ${nameOf(archive)}...`);
          // A RAR extracts beside its parts, where an update's `old_files`
          // may also live, so that folder is left alone on cancel. The rest
          // extract into their own folder, which a cancel removes.
          const beside = kind === 'rar';
          const output = beside
            ? folderOf(archive)
            : archive.replace(ARCHIVE_SUFFIX, '');
          // Saved first: a cancel mid-extraction removes the half-written
          // folder, which would otherwise block an update's restore. Only a
          // folder this extraction creates: one already there (the installed
          // game, when the archive is named after it) is merged into, never
          // removed. A resumed extraction keeps the earlier attempt's claim.
          const fresh =
            !beside &&
            (record.extracted === output ||
              !(yield* files
                .exists(output)
                .pipe(Effect.orElseSucceed(() => true))));
          if (fresh) yield* save({ ...record, extracted: output });
          // Extraction fails transiently while antivirus scans the archive.
          const extracted = yield* files
            .extract(record.id, archive, output)
            .pipe(
              Effect.retry({ times: 2 }),
              Effect.mapError((error) => failure(record.id, error.message))
            );
          // Archives commonly wrap everything in one folder.
          const root = beside
            ? extracted
            : yield* files
                .contentRoot(extracted)
                .pipe(Effect.orElseSucceed(() => extracted));
          return {
            record: {
              ...record,
              path: `${root.replace(/[/\\]+$/, '')}/`,
              extracted: fresh ? output : undefined,
              step: 'setup' as const,
            },
            archive,
          };
        });

      // ---- setup ---------------------------------------------------------------

      const setupData = (
        record: DownloadRecord,
        current: LibraryInfo | null
      ): SetupCommandData => {
        const request = record.request;
        const base = {
          path: record.path,
          type: request.downloadType as 'direct' | 'torrent' | 'magnet',
          name: request.name,
          usedRealDebrid: record.debrid !== undefined,
          clearOldFilesBeforeUpdate: request.clearOldFilesBeforeUpdate,
          appID: record.appID,
          storefront: request.storefront,
          // Every HTTP-fetched file (direct or via debrid), as the renderer
          // sent; a local torrent's files are the client's, not ours.
          multiPartFiles: isLocalTorrent(record)
            ? []
            : record.files.map((file, index) => ({
                name:
                  (request.downloadType === 'direct'
                    ? request.files?.[index]?.name
                    : undefined) ?? nameOf(file.path),
                path: file.path,
                downloadURL: file.link,
                headers: file.headers,
              })),
          manifest: request.manifest ?? {},
        };
        return record.update && current
          ? { ...base, for: 'update', currentLibraryInfo: current }
          : { ...base, for: 'game' };
      };

      /**
       * Where an update's old files go, or undefined when it keeps them. A
       * local torrent from before `ownFolder` wrote among the installed
       * game's files, so one whose `contents` are unknown updates in place:
       * staging could move the new download aside.
       */
      const stagingFolder = (record: DownloadRecord) =>
        !record.update ||
        record.request.clearOldFilesBeforeUpdate === false ||
        (isLocalTorrent(record) && !record.contents && !ownFolder(record))
          ? undefined
          : folderOf(record.path);

      /**
       * Moves an update's existing files aside (unless the addon asked for an
       * in-place update). A dirty stage is reverted immediately: retrying on a
       * half-moved folder would be worse than no backup. One that won't
       * revert fails the step, keeping `staged` so the backup is not lost.
       */
      const stageOldFiles = (record: DownloadRecord) =>
        Effect.gen(function* () {
          const folder = stagingFolder(record);
          if (!folder) return undefined;
          yield* log(record.id, 'Moving old files to old_files');
          const keep = [
            ...record.files.map((file) => nameOf(file.path)),
            ...originalsOf(record).map(nameOf),
            ...(isLocalTorrent(record)
              ? [
                  `${nameOf(record.path)}.torrent`,
                  // In its own folder, so a match here is the old install's.
                  ...(ownFolder(record) ? [] : (record.contents ?? [])),
                ]
              : []),
          ];
          const result = yield* files
            .stageOldFiles(folder, keep)
            .pipe(Effect.orElseSucceed(() => ({ staged: true, failed: 1 })));
          if (result.failed > 0) {
            if (!(yield* restoreOldFiles({ ...record, staged: folder })))
              return yield* unrestored(record);
            return undefined;
          }
          return result.staged ? folder : undefined;
        });

      /**
       * Every installed game's folder, since games of one name share theirs.
       * Once staged, the record's own is in the backup and what sits there
       * now is the replacement.
       */
      const installedFolders = (record: DownloadRecord) =>
        library.list.pipe(
          Effect.map((games) =>
            games
              .filter((game) => !record.staged || game.appID !== record.appID)
              .map((game) => game.cwd)
          ),
          Effect.orElseSucceed((): string[] => [])
        );

      /**
       * Whether removing `path` would take an installed game with it (one of
       * the `installed` folders, or an update's folder or staged backup): the
       * same folder, or one that contains it.
       */
      const holdsInstall = (
        path: string,
        record: DownloadRecord,
        installed: readonly string[]
      ) => {
        const normal = (folder: string) =>
          folder.replace(/\\/g, '/').replace(/\/+$/, '');
        const target = normal(path);
        return [
          record.update ? (record.staged ?? folderOf(record.path)) : undefined,
          ...installed,
        ].some((folder) => {
          if (!folder) return false;
          const held = normal(folder);
          return held === target || held.startsWith(`${target}/`);
        });
      };

      /**
       * Puts staged old files back (an update that did not finish); false
       * when some would not move back. They replace what the update wrote,
       * except while staging: nothing is written yet, so whatever is in the
       * way is the installed game's own.
       */
      const restoreOldFiles = (record: DownloadRecord) =>
        record.staged
          ? files
              .revertOldFiles(record.staged, record.step !== 'download')
              .pipe(Effect.orElseSucceed(() => false))
          : Effect.succeed(true);

      /** Puts back the game files a download replaced; false if any won't. */
      const restoreOriginals = (record: DownloadRecord) =>
        Effect.gen(function* () {
          const originals = originalsOf(record);
          if (originals.length === 0) return true;
          yield* engines.discard(record.files);
          for (const path of originals)
            if (
              yield* files.exists(path).pipe(Effect.orElseSucceed(() => true))
            )
              return false;
          return true;
        });

      /** Deletes an applied update's backup. */
      const dispose = (record: DownloadRecord) =>
        Effect.gen(function* () {
          if (record.staged)
            yield* files.discardOldFiles(record.staged).pipe(Effect.ignore);
          const originals = originalsOf(record);
          if (originals.length > 0)
            yield* files.remove(originals).pipe(Effect.ignore);
        });

      const unrestored = (record: DownloadRecord) =>
        failure(
          record.id,
          `${record.request.name}'s old files could not be put back; they are still in old_files`
        );

      /**
       * Forgets a record that is over once its backup is back. One whose
       * backup would not move back stays as a failed setup instead, so the
       * old install is never lost track of and dismissing it tries again. An
       * applied update has nothing to put back: the library already has it.
       */
      const settle = (record: DownloadRecord) =>
        Effect.gen(function* () {
          if (record.step === 'dispose') {
            yield* dispose(record);
            return yield* forget(record.id);
          }
          const message = `${record.request.name}'s old files could not be put back; they are still in its folder (old_files or .ogi-old-*). Remove it to try again.`;
          const own = ownFolder(record);
          const givenUp = {
            ...record,
            error: message,
            unrestored: true as const,
          };
          // Saved first: cut off half-way, this may only ever be finished,
          // not resumed or cancelled over the files already back.
          if (record.staged || own || originalsOf(record).length > 0)
            yield* save(givenUp).pipe(Effect.ignore);
          // Gone from the client too, which would otherwise refuse the same
          // torrent for the next attempt's folder.
          if (own) {
            yield* engines.release(own);
            yield* files.remove([own]).pipe(Effect.ignore);
          }
          const originals = yield* restoreOriginals(record);
          if ((yield* restoreOldFiles(record)) && originals)
            return yield* forget(record.id);
          yield* notify('error', message);
          yield* save(givenUp).pipe(Effect.ignore);
        });

      /** The record at its next step, or undefined when it is done. */
      const setup = (record: DownloadRecord) =>
        Effect.gen(function* () {
          const installer = yield* Installer;
          const current = record.update
            ? yield* (yield* Library)
                .get(record.appID)
                .pipe(Effect.orElseSucceed(() => null))
            : null;
          if (record.update && !current)
            return yield* new GameNotFound({ gameId: record.appID });

          yield* show(record, 'setting-up');
          yield* downloads.report(record.id, { progress: 0, speed: 0 });
          const result = yield* (yield* AddonCalls).setup(
            record.request.addonSource,
            setupData(record, current),
            (progress) =>
              downloads
                .report(record.id, {
                  progress: progress.progress / 100,
                })
                .pipe(
                  Effect.zipRight(downloads.setLogs(record.id, progress.logs))
                )
          );

          if (record.update) {
            if (result.version !== record.update.version)
              return yield* failure(
                record.id,
                `Version mismatch: expected ${record.update.version}, got ${result.version}`
              );
            return { ...record, step: 'apply' as const, applying: result };
          }

          const outcome = yield* installer.install({
            ...result,
            name: record.request.name,
            appID: record.appID,
            storefront: record.request.storefront,
            addonsource: record.request.addonSource,
            capsuleImage: record.request.capsuleImage ?? '',
            coverImage: record.request.coverImage ?? '',
          });
          if (outcome === 'failed')
            return yield* failure(
              record.id,
              'The game could not be added to the library.'
            );
          if (outcome === 'needs-redistributables')
            return { ...record, step: 'redistributables' as const };
          yield* notify(
            'success',
            `Setup complete for ${record.request.name}!`
          );
          return undefined;
        });

      /**
       * Saves an update to the library. Its result was saved first, so a
       * crash in here applies it again instead of running the addon's setup
       * over the finished version. A refused one (a missing executable, say)
       * goes back to setup, backup and all.
       */
      const apply = (record: DownloadRecord) =>
        Effect.gen(function* () {
          yield* show(record, 'setting-up');
          if (!record.applying)
            return yield* failure(record.id, 'The update has no setup result');
          yield* (yield* Installer)
            .update(record.appID, record.applying, record.request.addonSource)
            .pipe(
              Effect.tapError(() =>
                save({ ...record, step: 'setup', applying: undefined }).pipe(
                  Effect.ignore
                )
              )
            );
        });

      const redistributables = (record: DownloadRecord) =>
        Effect.gen(function* () {
          yield* show(record, 'installing-redistributables');
          const result = yield* (yield* Installer).redistributables(
            record.appID,
            record.id
          );
          // The game is already in the library; failing here keeps the record
          // at this step, so retrySetup reruns only the redistributables.
          if (result !== 'success')
            return yield* failure(
              record.id,
              `${record.request.name} was installed, but some redistributables failed.`
            );
          yield* notify(
            'success',
            `Setup complete for ${record.request.name}!`
          );
        });

      // ---- the state machine ------------------------------------------------

      /**
       * Runs a record from its saved step to the end. Failing after the files
       * are on disk keeps the record as a failed setup.
       */
      const run = (start: DownloadRecord): Effect.Effect<void, never> =>
        Effect.gen(function* () {
          let record = start;
          yield* show(record, 'queued');
          if (record.step === 'download' && record.files.length === 0)
            record = yield* save(yield* resolve(record));

          // A crash during staging: the transfer is done and the backup folder
          // was saved before files moved. Put them back and stage again.
          if (record.step === 'download' && record.staged) {
            if (!(yield* restoreOldFiles(record)))
              return yield* unrestored(record);
            record = yield* save({ ...record, staged: undefined });
            record = yield* save(yield* afterDownload(record));
          }
          if (record.step === 'download') {
            const guarded = withOriginals(record);
            if (guarded !== record) record = yield* save(guarded);
            const outcome = yield* download(record);
            if (outcome._tag === 'Cancelled') return;
            // A dead link never comes back: it fails for good (clearable),
            // with nothing left behind. Anything else parks to resume.
            if (outcome._tag === 'Failed' && !outcome.retryable) {
              yield* log(record.id, `Failed: ${outcome.error}`);
              yield* notify('error', outcome.error);
              const latest = records.get(record.id) ?? record;
              // A local torrent writes into its folder as it goes, so only
              // the entries it reports are its own (none: it never started,
              // and the folder may be another card's). An in-place update's
              // are the installed game's too. The HTTP engine (debrid links
              // too) only swaps its targets in once all of them arrived, so
              // files already there are not its own.
              if (isLocalTorrent(latest)) {
                const installed = yield* installedFolders(latest);
                const written = torrentEntries({
                  ...latest,
                  contents: outcome.entries,
                }).filter((path) => !holdsInstall(path, latest, installed));
                if (written.length > 0) {
                  yield* engines.release(latest.files[0]?.path ?? '');
                  yield* files.remove(written).pipe(Effect.ignore);
                }
              } else yield* engines.discard(latest.files);
              yield* settle(latest);
              return yield* downloads.report(record.id, {
                status: 'error',
                error: outcome.error,
                speed: 0,
              });
            }
            if (outcome._tag === 'Failed') {
              // A parked local torrent's cancel deletes only what it wrote.
              if (outcome.entries?.length && !record.update)
                yield* save({ ...record, contents: outcome.entries }).pipe(
                  Effect.ignore
                );
              return yield* failure(record.id, outcome.error);
            }
            record = yield* save(
              yield* afterDownload(
                outcome.entries?.length
                  ? { ...record, contents: outcome.entries }
                  : record
              )
            );
          }
          const archive = archiveOf(record.step);
          if (archive) {
            const done = yield* extract(record, archive);
            // Saved before the archive goes: a restart in between still finds
            // it and extracts again instead of failing on a missing archive.
            record = yield* save(done.record);
            // A split archive goes whole, not just its first volume.
            yield* files
              .remove(volumesOf(record, done.archive))
              .pipe(Effect.ignore);
          }
          if (record.step === 'setup') {
            const next = yield* setup(record);
            if (next) record = yield* save(next);
          }
          if (record.step === 'apply') {
            yield* apply(record);
            // Only now is the old install dead weight.
            record = yield* save({ ...record, step: 'dispose' });
          }
          if (record.step === 'dispose') {
            yield* dispose(record);
            yield* notify(
              'success',
              `Updated ${record.request.name} to version ${record.update?.version}`
            );
          }
          if (record.step === 'redistributables')
            yield* redistributables(record);

          yield* forget(record.id);
          yield* downloads.report(record.id, {
            // A local torrent keeps seeding after setup.
            status: isLocalTorrent(record) ? 'seeding' : 'completed',
            progress: 1,
            speed: 0,
            phase: null,
          });
        }).pipe(
          Effect.catchAllCause((cause) =>
            Effect.gen(function* () {
              // A cancel or shutdown is no failure. A defect (storage dying,
              // say) is, or its card would freeze and block the game; its
              // details go to the host's log only.
              const reason = Cause.failureOrCause(cause);
              if (Either.isRight(reason)) {
                if (Cause.isInterruptedOnly(reason.right))
                  return yield* Effect.failCause(reason.right);
                yield* Effect.logError(
                  `Download ${start.id} died`,
                  reason.right
                );
              }
              const message = Either.isLeft(reason)
                ? formatError(reason.left) || 'Setup failed'
                : `${start.request.name} stopped on an unexpected error`;
              const latest = records.get(start.id) ?? start;
              const saved = persisted.get(start.id) ?? start;
              yield* log(start.id, `Failed: ${message}`);
              yield* notify('error', message);
              // Already over, but the store died forgetting it: saving it
              // again would bring back a finished download.
              if (!records.has(start.id))
                return yield* downloads.report(start.id, {
                  status: 'error',
                  error: message,
                  speed: 0,
                });
              // Resume from the last step that reached disk (a later one whose
              // save failed may need inputs that step would remove). Only a
              // finished transfer moves past it, since its next step deletes
              // nothing, and so does an applied update, whose backup must not
              // come back. Otherwise a staged backup is kept, so it can be
              // restored.
              const resume: DownloadRecord =
                latest.step === 'dispose' ||
                (saved.step === 'download' && latest.step !== 'download')
                  ? latest
                  : { ...saved, staged: latest.staged ?? saved.staged };
              if (resume.step === 'download') {
                // Failed before any file was resolved: nothing to keep.
                if (latest.files.length === 0) {
                  yield* downloads.report(start.id, {
                    status: 'error',
                    error: message,
                    speed: 0,
                  });
                  return yield* forget(start.id);
                }
                // A retryable failed transfer keeps its partial files and
                // parks, like one paused across a restart: resume starts the
                // engine again, cancel deletes what it wrote.
                yield* downloads.report(start.id, {
                  status: 'paused',
                  error: message,
                  speed: 0,
                });
                return yield* save(latest).pipe(Effect.ignore);
              }
              yield* downloads.report(start.id, {
                status: 'error',
                error: message,
                speed: 0,
              });
              // Best effort: if even this fails, the record on disk still
              // resumes from its last saved step after a restart.
              yield* save({ ...resume, error: message }).pipe(Effect.ignore);
            })
          ),
          Effect.provide(context)
        );

      const launch = (record: DownloadRecord) =>
        FiberMap.run(fibers, record.id, run(record));

      // ---- restore ---------------------------------------------------------------

      // Records outlive the process. A download that was mid-transfer comes
      // back paused (resuming restarts its engine); anything past the
      // transfer resumes on its own; failed setups wait for a retry.
      for (const record of yield* store.list) {
        records.set(record.id, record);
        if (record.error !== undefined) continue;
        // A `staged` download finished its transfer (`run` picks it up after
        // the transfer); only an unfinished transfer waits for a resume.
        if (
          record.step === 'download' &&
          record.files.length > 0 &&
          !record.staged
        )
          yield* show(record, 'paused');
        else yield* launch(record);
      }
      yield* refreshFailed;

      // ---- sleep lock ------------------------------------------------------------

      const sleepLock = yield* SleepLock;
      yield* Effect.forkScoped(
        Effect.scoped(
          Effect.gen(function* () {
            const { snapshot, updates } = yield* downloads.watch;
            const statuses = new Map(snapshot.map((d) => [d.id, d.status]));
            let awake = false;
            const sync = Effect.suspend(() => {
              const busy = [...statuses.values()].some((s) => BUSY.has(s));
              if (busy === awake) return Effect.void;
              awake = busy;
              return sleepLock.set(busy);
            });
            yield* sync;
            yield* Stream.runForEach(updates, (change) => {
              if (change._tag === 'Upsert')
                statuses.set(change.download.id, change.download.status);
              else statuses.delete(change.id);
              return sync;
            });
          })
        )
      );

      return {
        enqueue: ({ appID, request, update }) =>
          Effect.gen(function* () {
            // One job per game: two would write the same paths, and cancelling
            // one could delete the other's files. A double-click or a second
            // client gets told, instead of a second job. (Checked and taken in
            // one synchronous step, since `save` puts it in `records` first.)
            for (const existing of records.values())
              if (existing.appID === appID)
                return yield* failure(
                  existing.id,
                  `${existing.request.name} is already downloading`
                );
            const id = newId();
            const record = yield* save({
              id,
              appID,
              request,
              update,
              path: '',
              files: [],
              step: 'download',
              retryCount: 0,
              updatedAt: Date.now(),
            }).pipe(
              Effect.tapError(() => Effect.sync(() => records.delete(id)))
            );
            yield* show(record, 'queued');
            yield* launch(record);
            return record.id;
          }),

        retry: (id) =>
          Effect.gen(function* () {
            const record = records.get(id);
            if (!record || record.error === undefined)
              return yield* failure(id, `No failed setup ${id}`);
            if (record.unrestored)
              return yield* failure(
                id,
                `${record.request.name} can't be retried: its old files are still in old_files. Remove it to put them back.`
              );
            const next = yield* save({
              ...record,
              error: undefined,
              retryCount: record.retryCount + 1,
            });
            // Its card may have been cleared while it sat failed.
            yield* downloads.reopen(id);
            yield* launch(next);
          }),

        // A failed update keeps its backup for the retry; giving up on it puts
        // the old install back.
        dismiss: (id) =>
          Effect.gen(function* () {
            // A stale failed list (another client retried it) must not tear
            // down a setup that is writing files again.
            const current = records.get(id);
            if (
              current &&
              (current.error === undefined || (yield* FiberMap.has(fibers, id)))
            )
              return yield* failure(id, 'Only a failed setup can be dismissed');
            yield* FiberMap.remove(fibers, id);
            const record = records.get(id);
            yield* record ? settle(record) : forget(id);
            yield* downloads.remove(id);
          }),

        restart: (id) =>
          Effect.gen(function* () {
            const record = records.get(id);
            if (!record || record.step !== 'download' || record.unrestored)
              return false;
            if (yield* FiberMap.has(fibers, id)) return false;
            yield* launch(record);
            return true;
          }),

        enqueueFiles: (input) =>
          Effect.gen(function* () {
            const id = newId();
            const ended = yield* Deferred.make<EngineOutcome>();
            rawFiles.add(id);
            const queuePosition = nextPosition();
            yield* downloads.report(id, {
              status: 'queued',
              name: input.name,
              appID: input.appID,
              addonSource: input.addonSource,
              capsuleImage: input.capsuleImage,
              coverImage: input.coverImage,
              totalParts: input.files.length,
              queuePosition,
              isAddonDownload: true,
            });
            // Nothing resumes a raw download, so a shutdown cancels it too
            // (its part files go).
            const run = inLane(
              id,
              transferOn(id, engines.direct(input.files), false)
            ).pipe(
              // A cancel removes the card itself (`cancel` below).
              Effect.tap((outcome) =>
                outcome._tag === 'Completed'
                  ? downloads.report(id, {
                      status: 'completed',
                      progress: 1,
                      speed: 0,
                    })
                  : outcome._tag === 'Failed'
                    ? downloads
                        .report(id, {
                          status: 'error',
                          error: outcome.error,
                          speed: 0,
                        })
                        // Nothing resumes a raw download: its part files
                        // go, whatever was already at the targets stays.
                        .pipe(Effect.zipRight(engines.discard(input.files)))
                    : downloads.remove(id)
              ),
              Effect.onExit((exit) =>
                Deferred.succeed(
                  ended,
                  Exit.isSuccess(exit)
                    ? exit.value
                    : ({ _tag: 'Cancelled' } as const)
                )
              ),
              Effect.ensuring(Effect.sync(() => rawFiles.delete(id)))
            );
            yield* FiberMap.run(fibers, id, run);
            return { id, queuePosition, done: Deferred.await(ended) };
          }),

        cancel: (id) =>
          Effect.gen(function* () {
            // Raw files: stopping the fiber stops (and cleans up) its engine.
            if (rawFiles.has(id)) {
              yield* FiberMap.remove(fibers, id);
              yield* downloads.remove(id);
              return true;
            }
            const record = records.get(id);
            if (!record) return false;
            // An addon's setup can't be stopped from here: its handler keeps
            // writing to the folder. Refuse instead of deleting under it (a
            // failed setup can still be dismissed once it ends).
            const card = yield* downloads.get(id);
            if (
              ['setup', 'apply', 'dispose'].includes(record.step) &&
              card?.status === 'setting-up'
            )
              return yield* failure(
                id,
                'Setup is running in the addon and cannot be cancelled'
              );
            const engine = yield* downloads.engineOf(id);
            yield* FiberMap.remove(fibers, id);
            if (engine) yield* engines.cancel(engine);
            // The latest record: the fiber may have staged since `record`.
            yield* discardWritten(records.get(id) ?? record);
            yield* downloads.remove(id);
            yield* notify('info', `Cancelled download: ${record.request.name}`);
            return true;
          }),

        failedSetups: Effect.gen(function* () {
          // `changes` emits the current value first; the snapshot covers it.
          const updates = Stream.drop(failed.changes, 1);
          return { snapshot: yield* SubscriptionRef.get(failed), updates };
        }),
      };
    })
  );

/**
 * `downloads.*` methods that need the pipeline. `resume` tries the live
 * engine first and restarts it from the record when it is gone (paused
 * across a restart); `cancel` also deletes the files and the record.
 */
export const PipelineHandlers: Implementation<
  Pipeline | Downloads | DownloadControl
> = implement<typeof DownloadsGroup, Pipeline | Downloads | DownloadControl>(
  DownloadsGroup,
  {
    enqueue: ({ appID, addonSource, result, update }) =>
      Effect.flatMap(Pipeline, (pipeline) =>
        pipeline.enqueue({
          appID,
          update,
          request: { ...(result as DownloadRequest), addonSource },
        })
      ).pipe(Effect.map((id) => ({ id }))),
    resume: ({ id }) =>
      Effect.gen(function* () {
        if (yield* (yield* Pipeline).restart(id)) return;
        yield* controlEngine('resume', id);
      }),
    cancel: ({ id }) =>
      Effect.gen(function* () {
        if (yield* (yield* Pipeline).cancel(id)) return;
        // Not a pipeline download (an engine-only card): stop the engine.
        yield* controlEngine('cancel', id);
      }),
    failedSetups: () =>
      Effect.flatMap(Pipeline, (pipeline) => pipeline.failedSetups),
    retrySetup: ({ id }) =>
      Effect.flatMap(Pipeline, (pipeline) => pipeline.retry(id)),
    dismissSetup: ({ id }) =>
      Effect.flatMap(Pipeline, (pipeline) => pipeline.dismiss(id)),
  }
);
