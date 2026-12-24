import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import {
  DownloadControl,
  type DownloadPatch,
  Downloads,
  type EngineOutcome,
  Engines,
  type FileJob,
} from '@ogi-sdk/core';
import { DownloadError, formatError } from '@ogi-sdk/errors';
import { Context, Effect, Layer } from 'effect';
import { type DownloadRoots, safePath } from './paths';

/** Network trouble worth another attempt, as opposed to a bad response. */
export class Transient extends Error {}

/**
 * Whether a failed transfer may work if resumed later: network trouble, an
 * abort, or the disk (full, a file locked). Anything else (a 404, a path
 * outside the roots, a bad response) fails the same way every time.
 */
export const retryable = (cause: unknown): boolean =>
  cause instanceof Transient ||
  (cause instanceof Error &&
    (cause.name === 'AbortError' ||
      typeof (cause as NodeJS.ErrnoException).code === 'string'));

const RETRIES = 5;
/** Statuses a server sends when it is briefly overloaded or restarting. */
export const RETRY_STATUS: ReadonlySet<number> = new Set([
  408, 429, 500, 502, 503, 504,
]);

/**
 * Where a file downloads before it replaces its target. Named after the
 * target so a restarted host resumes it instead of starting over.
 */
export const partOf = (target: string): string =>
  join(dirname(target), `.${basename(target)}.ogi-part`);

/**
 * The part's ETag or Last-Modified, so a restart only resumes the same file,
 * then (on a second line) the file's total size: a restart resumes a part
 * with no validator only at that size, and skips one that is already whole.
 */
export const identityOf = (target: string): string => `${partOf(target)}.id`;

/** A strong ETag, else Last-Modified: what If-Range may carry. */
const validatorOf = (response: Response): string | null => {
  const etag = response.headers.get('ETag');
  return etag && !etag.startsWith('W/')
    ? etag
    : response.headers.get('Last-Modified');
};

/** Waits `ms`, or until `signal` aborts. */
const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });

/**
 * How `file`'s paths are checked: under `roots`, or (a trusted addon file)
 * only resolved.
 */
const guardOf =
  (roots: readonly string[], file: FileJob) =>
  (path: string): Promise<string> =>
    file.trusted ? Promise.resolve(resolve(path)) : safePath(roots, path);

/** Deletes the part files (never the files themselves) of `files`. */
const removeParts = async (
  roots: readonly string[],
  files: Iterable<FileJob>
): Promise<void> => {
  for (const file of files) {
    const guard = guardOf(roots, file);
    for (const path of [partOf(file.path), identityOf(file.path)])
      await guard(path)
        .then((checked) => rm(checked, { force: true }))
        .catch(() => {});
  }
};

/**
 * Moves the originals an update's `files` replaced back over their targets,
 * which are the update's own wherever an original was set aside.
 */
const restoreOriginals = async (
  roots: readonly string[],
  files: Iterable<FileJob>
): Promise<void> => {
  for (const file of files) {
    if (!file.original) continue;
    const guard = guardOf(roots, file);
    // One that won't move stays put; the pipeline checks for it.
    await Promise.all([guard(file.original), guard(file.path)])
      .then(async ([original, target]) => {
        await lstat(original);
        // A folder (the addon's) would block the rename; a file is replaced.
        if ((await lstat(target).catch(() => null))?.isDirectory())
          await rm(target, { recursive: true });
        await rename(original, target);
      })
      .catch(() => {});
  }
};

/** Opens `path` for writing without following a link planted in its place. */
const openNoFollow = (path: string, flags: number) =>
  open(
    path,
    flags | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0),
    0o644
  );

class Transfer {
  private request?: AbortController;
  /** Each file's size once its server named it (0 until then). */
  private sizes: number[] = [];
  private paused?: PromiseWithResolvers<void>;
  /** Only a cancel deletes the part files; anything else keeps them to resume. */
  private stop?: 'cancel' | 'shutdown';

  constructor(
    private readonly downloadRoots: DownloadRoots,
    private readonly report: (patch: DownloadPatch) => Promise<void>,
    /** Bytes per second, read once per download; 0 is unlimited. */
    private readonly limit: () => Promise<number> = async () => 0
  ) {}

  async pause(): Promise<void> {
    if (this.paused || this.stop) return;
    this.paused = Promise.withResolvers<void>();
    this.request?.abort();
    await this.report({ status: 'paused', speed: 0 });
  }

  resume(): void {
    this.paused?.resolve();
    this.paused = undefined;
  }

  end(reason: 'cancel' | 'shutdown'): void {
    this.stop ??= reason;
    this.request?.abort();
    this.resume();
  }

  async run(files: readonly FileJob[]): Promise<EngineOutcome> {
    /** target → its part and the file it came from. */
    const staged = new Map<string, { part: string; file: FileJob }>();
    /** Targets already swapped in, with where the original (if any) went. */
    const swapped: {
      target: string;
      part: string;
      backup?: string;
      /** The backup outlives the transfer: it is the file's `original`. */
      keep: boolean;
    }[] = [];
    let roots: readonly string[] = [];
    try {
      if (!files.length) throw new Error('No files to download');
      roots = await this.downloadRoots();
      const limit = await this.limit();
      this.sizes = await this.probeSizes(files);
      for (const [index, file] of files.entries()) {
        const guard = guardOf(roots, file);
        const target = await guard(file.path);
        if (staged.has(target)) throw new Error('Duplicate download filename');
        await mkdir(dirname(target), { recursive: true });
        const part = await guard(partOf(target));
        const identity = await guard(identityOf(target));
        // No symlink may stand in for the part file between check and open.
        const output = await openNoFollow(part, fsConstants.O_RDWR);
        staged.set(target, { part, file });
        try {
          await this.download(
            file,
            output,
            identity,
            index,
            files.length,
            limit
          );
        } finally {
          await output.close();
        }
      }

      // A failed HTTP response must never replace a working installation,
      // so targets are all replaced or none: each original is set aside
      // first, and if a later one fails or the download is cancelled, every
      // new file goes back to its part and the originals return.
      while (this.paused) await this.paused.promise;
      if (this.stop) return { _tag: 'Cancelled' };
      for (const [target, { part, file }] of staged) {
        if (this.stop) throw new Error('Cancelled');
        const guard = guardOf(roots, file);
        await guard(part);
        await guard(target);
        const current = await lstat(target).catch(() => null);
        if (current && !current.isFile())
          throw new Error(`Not a file: ${target}`);
        // With an `original` already set aside (a crash mid-swap), what is
        // at the target is this download's own and must not replace it.
        const original = file.original && (await guard(file.original));
        const keep =
          !!original &&
          (await lstat(original).then(
            () => false,
            (error: NodeJS.ErrnoException) => {
              if (error.code !== 'ENOENT') throw error;
              return true;
            }
          ));
        const spare = keep
          ? original
          : join(dirname(target), `.ogi-${randomUUID()}.bak`);
        const backup = current ? spare : undefined;
        if (backup) await rename(target, backup);
        swapped.push({ target, part, backup, keep });
        await rename(part, target);
      }
      for (const { target, backup, keep } of swapped.splice(0)) {
        if (backup && !keep) await rm(backup, { force: true });
        await rm(identityOf(target), { force: true });
      }
      staged.clear();
      return { _tag: 'Completed' };
    } catch (cause) {
      return this.stop
        ? { _tag: 'Cancelled' }
        : {
            _tag: 'Failed',
            error: formatError(cause),
            retryable: retryable(cause),
          };
    } finally {
      for (const { target, part, backup } of swapped.reverse()) {
        await rename(target, part).catch(() => {});
        if (backup) await rename(backup, target).catch(() => {});
      }
      // A failed transfer parks in the pipeline; its resume continues here
      // and its cancel goes through `discard`.
      if (this.stop === 'cancel')
        await removeParts(
          roots,
          [...staged].map(([path, { file }]) => ({ ...file, path }))
        );
    }
  }

  /**
   * Fetches one file into `output`, continuing from what it already holds
   * with a Range + If-Range request. The validator and total size are saved
   * at `identity`. A server that sends no validator still resumes (a pause,
   * a retry, a restart), as long as its Content-Range names the size first
   * seen; a part with neither starts over rather than splicing two versions
   * together. A server that ignores the range sends the whole file, which
   * replaces the part; one that sends only part of the rest gets asked for
   * the remainder. Dropped connections and
   * overloaded servers are retried with backoff. A `limit` (bytes per
   * second) paces the reads. A part an earlier run finished is not asked
   * for again: its link may have expired since.
   */
  private async download(
    file: FileJob,
    output: FileHandle,
    identity: string,
    index: number,
    count: number,
    limit: number
  ): Promise<number> {
    const url = new URL(file.link);
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
      throw new Error('Only HTTP and HTTPS downloads are supported');
    const headers = new Headers(file.headers);
    headers.delete('OGI-Parallel-Limit');
    headers.set('Accept-Encoding', 'identity');

    let received = (await output.stat()).size;
    const [saved, whole] = await readFile(identity, 'utf8').then(
      (text) => text.split('\n'),
      (): string[] => []
    );
    let validator: string | null = saved?.trim() || null;
    /** Saves the validator and, once known, the total size. */
    const identify = async (size: number) => {
      const text = `${validator ?? ''}${size ? `\n${size}` : ''}`;
      const file = await openNoFollow(
        identity,
        fsConstants.O_WRONLY | fsConstants.O_TRUNC
      );
      await file.writeFile(text).finally(() => file.close());
    };
    /** Marks the part whole and reports it done. */
    const finish = async () => {
      await identify(received);
      this.sizes[index] = received;
      await this.report({
        progress: (index + 1) / count,
        speed: 0,
        size: this.knownSize(),
      });
      return received;
    };
    if (whole && Number(whole) === received) {
      while (this.paused) await this.paused.promise;
      if (this.stop) throw new Error('Cancelled');
      return finish();
    }
    /** The file's total size as first seen, by any run (0: not yet known). */
    let firstSize = Number(whole) || 0;
    const restart = async () => {
      await output.truncate(0);
      received = 0;
      firstSize = 0;
    };
    let failures = 0;
    /** The furthest any attempt got: one starting over earns no new retries. */
    let furthest = received;
    for (;;) {
      while (this.paused) await this.paused.promise;
      if (this.stop) throw new Error('Cancelled');
      // Bytes of unknown origin (a part from an earlier run with no
      // validator or size) can't be proven to belong to this file.
      if (received && !validator && !firstSize) await restart();
      const request = new AbortController();
      this.request = request;
      // If-Range makes a changed file come back whole instead of spliced.
      if (received) headers.set('Range', `bytes=${received}-`);
      else headers.delete('Range');
      if (received && validator) headers.set('If-Range', validator);
      else headers.delete('If-Range');
      try {
        await this.report({
          status: 'downloading',
          part: index + 1,
          totalParts: count,
          speed: 0,
        });
        const response = await fetch(url, {
          headers,
          signal: request.signal,
          decompress: false,
        }).catch((cause) => {
          throw request.signal.aborted
            ? cause
            : new Transient(formatError(cause));
        });
        if (
          response.headers.get('Content-Encoding') &&
          response.headers.get('Content-Encoding') !== 'identity'
        )
          throw new Error('Unexpected HTTP content encoding');
        let size: number;
        /** Where this response's bytes end (0: wherever the body does). */
        let end = 0;
        if (response.status === 206) {
          const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
            response.headers.get('Content-Range') ?? ''
          );
          // Any range from the offset asked for will do: a server may send
          // less than the rest, and the next request continues from there.
          if (
            !range ||
            !headers.has('Range') ||
            Number(range[1]) !== received ||
            Number(range[2]) < received ||
            Number(range[2]) >= Number(range[3])
          )
            throw new Error('Unexpected HTTP download range');
          // A server that skipped If-Range still names the file it sent;
          // one with no validator at least must still be the same size.
          const sent = validatorOf(response);
          if (
            (sent && sent !== validator) ||
            (!validator && Number(range[3]) !== firstSize)
          ) {
            await response.body?.cancel();
            await restart();
            continue;
          }
          size = Number(range[3]);
          end = Number(range[2]) + 1;
        } else if (response.status === 200) {
          if (received) await restart();
          size = Number(response.headers.get('Content-Length'));
          end = size;
        } else if (response.status === 416 && received) {
          // The part holds the whole file only if the server still names
          // the same one; a matching length alone proves nothing.
          await response.body?.cancel();
          const total = /^bytes \*\/(\d+)$/.exec(
            response.headers.get('Content-Range') ?? ''
          );
          if (
            total &&
            Number(total[1]) === received &&
            validatorOf(response) === validator &&
            (validator || received === firstSize)
          )
            return await finish();
          await restart();
          continue;
        } else if (RETRY_STATUS.has(response.status)) {
          await response.body?.cancel();
          throw new Transient(`Download failed with HTTP ${response.status}`);
        } else {
          await response.body?.cancel();
          throw new Error(`Download failed with HTTP ${response.status}`);
        }
        // Saved before any byte lands, so a crash never leaves an
        // unidentified part that looks resumable.
        const sent = validatorOf(response) ?? (received ? validator : null);
        if (sent !== validator || !received) {
          validator = sent;
          await identify(size);
        }
        if (!response.body) throw new Error('Missing download body');
        firstSize ||= size;

        let previous = received;
        let since = performance.now();
        const started = since;
        const startedAt = received;
        if (size) this.sizes[index] = size;
        const progress = (speed: number, fraction: number) =>
          this.report({
            speed,
            size: this.knownSize(),
            progress: (index + fraction) / count,
          });
        const reader = response.body.getReader();
        for (;;) {
          const { done, value: chunk } = await reader.read().catch((cause) => {
            throw request.signal.aborted
              ? cause
              : new Transient(formatError(cause));
          });
          if (done) break;
          request.signal.throwIfAborted();
          if (end && received + chunk.length > end)
            throw new Error('HTTP download is longer than its range');
          let offset = 0;
          while (offset < chunk.length) {
            const { bytesWritten } = await output.write(
              chunk,
              offset,
              chunk.length - offset,
              received
            );
            if (!bytesWritten) throw new Error('Could not write download');
            offset += bytesWritten;
            received += bytesWritten;
          }
          // Behind schedule for the limit: wait until the bytes are due.
          if (limit > 0) {
            const due = ((received - startedAt) * 1000) / limit;
            const ahead = due - (performance.now() - started);
            if (ahead > 0) await sleep(ahead, request.signal);
            request.signal.throwIfAborted();
          }
          const now = performance.now();
          if (
            !request.signal.aborted &&
            (previous === 0 || now - since >= 250)
          ) {
            await progress(
              ((received - previous) * 1000) / Math.max(now - since, 1),
              size ? received / size : 0
            );
            previous = received;
            since = now;
          }
        }
        request.signal.throwIfAborted();
        if (end && received !== end)
          throw new Transient('Incomplete HTTP download');
        // A partial range: ask for what is left.
        if (size && received < size) continue;
        return await finish();
      } catch (error) {
        // A pause or cancel aborted it; the loop waits or stops.
        if (request.signal.aborted && !(error instanceof Transient)) continue;
        request.abort();
        if (!(error instanceof Transient)) throw error;
        // Getting further than ever before earns a fresh set of retries.
        failures = received > furthest ? 1 : failures + 1;
        furthest = Math.max(furthest, received);
        if (failures > RETRIES) throw error;
        await this.report({ speed: 0 });
        await this.backoff(1000 * 2 ** (failures - 1));
      }
    }
  }

  /**
   * Each file's size from a HEAD request, so a multi-file download shows its
   * whole total from the start. Best effort and bounded: a server that
   * refuses HEAD (or is slow) leaves 0, filled in once that file starts.
   */
  private async probeSizes(files: readonly FileJob[]): Promise<number[]> {
    if (files.length < 2) return files.map(() => 0);
    return Promise.all(
      files.map((file) => {
        const headers = new Headers(file.headers);
        headers.delete('OGI-Parallel-Limit');
        headers.set('Accept-Encoding', 'identity');
        return fetch(file.link, {
          method: 'HEAD',
          headers,
          signal: AbortSignal.timeout(5000),
        }).then(
          (response) =>
            response.ok
              ? Number(response.headers.get('Content-Length')) || 0
              : 0,
          () => 0
        );
      })
    );
  }

  /**
   * The sum of the file sizes known so far: the whole total once every file
   * started, a lower bound before.
   */
  private knownSize(): number {
    return this.sizes.reduce((total, size) => total + size, 0);
  }

  /** Waits before a retry; a pause or cancel ends the wait early. */
  private backoff(ms: number): Promise<void> {
    const wake = Promise.withResolvers<void>();
    const request = new AbortController();
    this.request = request;
    const timer = setTimeout(wake.resolve, ms);
    request.signal.addEventListener('abort', () => wake.resolve());
    return wake.promise.finally(() => clearTimeout(timer));
  }
}

/** Direct downloads under `roots`, paced to `limit` bytes per second (0: none). */
export const directEngines = (
  roots: DownloadRoots,
  limit?: () => Promise<number>
): Layer.Layer<Engines | DownloadControl, never, Downloads> =>
  Layer.scopedContext(
    Effect.gen(function* () {
      const downloads = yield* Downloads;
      const active = new Map<
        string,
        { transfer: Transfer; done: Promise<EngineOutcome> }
      >();
      const end = (id: string, reason: 'cancel' | 'shutdown') =>
        Effect.promise(async () => {
          const task = active.get(id);
          task?.transfer.end(reason);
          await task?.done;
        });
      const cancel = (id: string) => end(id, 'cancel');
      // Part files stay on disk for the paused download a restart brings back.
      yield* Effect.addFinalizer(() =>
        Effect.forEach([...active.keys()], (id) => end(id, 'shutdown'), {
          discard: true,
          concurrency: 'unbounded',
        })
      );

      const control = (id: string, action: 'pause' | 'resume' | 'cancel') =>
        Effect.suspend(() => {
          const task = active.get(id);
          if (!task)
            return Effect.fail(
              new DownloadError({
                downloadId: id,
                message: 'Download is not active',
              })
            );
          return action === 'cancel'
            ? cancel(id)
            : Effect.promise(async () => task.transfer[action]());
        });

      return Context.make(Engines, {
        direct: (files) =>
          Effect.sync(() => {
            const id = randomUUID();
            const transfer = new Transfer(
              roots,
              (patch) => Effect.runPromise(downloads.report(id, patch)),
              limit
            );
            const done = transfer.run(files).finally(() => active.delete(id));
            active.set(id, { transfer, done });
            return { id, done: Effect.promise(() => done) };
          }),
        torrent: () =>
          Effect.fail(
            new DownloadError({
              message: 'Torrent downloads require the desktop host',
            })
          ),
        cancel,
        discard: (files) =>
          Effect.tryPromise(async () => {
            const allowed = await roots();
            await removeParts(allowed, files);
            await restoreOriginals(allowed, files);
          }).pipe(Effect.ignore),
        release: () => Effect.void,
      }).pipe(
        Context.add(DownloadControl, {
          pause: (id) => control(id, 'pause'),
          resume: (id) => control(id, 'resume'),
          cancel: (id) => control(id, 'cancel'),
        })
      );
    })
  );
