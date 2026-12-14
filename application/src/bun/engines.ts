import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  rename,
  rm,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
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
class Transient extends Error {}

const RETRIES = 5;
/** Statuses a server sends when it is briefly overloaded or restarting. */
const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504]);

/**
 * Where a file downloads before it replaces its target. Named after the
 * target so a restarted host resumes it instead of starting over.
 */
export const partOf = (target: string): string =>
  join(dirname(target), `.${basename(target)}.ogi-part`);

class Transfer {
  private request?: AbortController;
  private paused?: PromiseWithResolvers<void>;
  /** A cancel deletes the part files; a shutdown keeps them to resume. */
  private stop?: 'cancel' | 'shutdown';

  constructor(
    private readonly downloadRoots: DownloadRoots,
    private readonly report: (patch: DownloadPatch) => Promise<void>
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
    const staged = new Map<string, string>();
    /** Targets already swapped out, with where the original went. */
    const replaced = new Map<string, string>();
    let completedBytes = 0;
    let roots: readonly string[] = [];
    try {
      if (!files.length) throw new Error('No files to download');
      roots = await this.downloadRoots();
      for (const [index, file] of files.entries()) {
        const target = await safePath(roots, file.path);
        if (staged.has(target)) throw new Error('Duplicate download filename');
        await mkdir(dirname(target), { recursive: true });
        const part = await safePath(roots, partOf(target));
        // No symlink may stand in for the part file between check and open.
        const output = await open(
          part,
          fsConstants.O_RDWR |
            fsConstants.O_CREAT |
            (fsConstants.O_NOFOLLOW ?? 0),
          0o644
        );
        staged.set(target, part);
        try {
          completedBytes += await this.download(
            file,
            output,
            index,
            files.length,
            completedBytes
          );
        } finally {
          await output.close();
        }
      }

      // A failed HTTP response must never replace a working installation,
      // so targets are all replaced or none: each one is set aside first
      // and put back if a later one fails or the download is cancelled.
      while (this.paused) await this.paused.promise;
      if (this.stop) return { _tag: 'Cancelled' };
      for (const [target, part] of staged) {
        if (this.stop) throw new Error('Cancelled');
        await safePath(roots, part);
        await safePath(roots, target);
        const current = await lstat(target).catch(() => null);
        if (current && !current.isFile())
          throw new Error(`Not a file: ${target}`);
        if (current) {
          const backup = join(dirname(target), `.ogi-${randomUUID()}.bak`);
          await rename(target, backup);
          replaced.set(target, backup);
        }
        await rename(part, target);
        staged.delete(target);
      }
      for (const backup of replaced.values()) await rm(backup, { force: true });
      replaced.clear();
      return { _tag: 'Completed' };
    } catch (cause) {
      return this.stop
        ? { _tag: 'Cancelled' }
        : { _tag: 'Failed', error: formatError(cause) };
    } finally {
      for (const [target, backup] of replaced)
        await rename(backup, target).catch(() => {});
      if (this.stop !== 'shutdown')
        for (const part of staged.values()) {
          await safePath(roots, part)
            .then((path) => rm(path, { force: true }))
            .catch(() => {});
        }
    }
  }

  /**
   * Fetches one file into `output`, continuing from what it already holds
   * with a Range request. A server that ignores the range sends the whole
   * file, which replaces the part. Dropped connections and overloaded
   * servers are retried with backoff.
   */
  private async download(
    file: FileJob,
    output: FileHandle,
    index: number,
    count: number,
    completed: number
  ): Promise<number> {
    const url = new URL(file.link);
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
      throw new Error('Only HTTP and HTTPS downloads are supported');
    const headers = new Headers(file.headers);
    headers.delete('OGI-Parallel-Limit');
    headers.set('Accept-Encoding', 'identity');

    let received = (await output.stat()).size;
    let validator: string | null = null;
    let failures = 0;
    for (;;) {
      while (this.paused) await this.paused.promise;
      if (this.stop) throw new Error('Cancelled');
      const request = new AbortController();
      this.request = request;
      // If-Range makes a changed file come back whole instead of spliced; a
      // part from before a restart has no validator, so it trusts the range.
      if (received) headers.set('Range', `bytes=${received}-`);
      else headers.delete('Range');
      if (received && validator) headers.set('If-Range', validator);
      else headers.delete('If-Range');
      const before = received;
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
        if (response.status === 206) {
          const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
            response.headers.get('Content-Range') ?? ''
          );
          if (
            !range ||
            !headers.has('Range') ||
            Number(range[1]) !== received ||
            Number(range[2]) + 1 !== Number(range[3])
          )
            throw new Error('Unexpected HTTP download range');
          size = Number(range[3]);
        } else if (response.status === 200) {
          if (received) await output.truncate(0);
          received = 0;
          size = Number(response.headers.get('Content-Length'));
        } else if (response.status === 416 && received) {
          // The part already holds the whole file, or no longer matches it.
          await response.body?.cancel();
          const total = /^bytes \*\/(\d+)$/.exec(
            response.headers.get('Content-Range') ?? ''
          );
          if (total && Number(total[1]) === received) {
            await this.report({ progress: (index + 1) / count, speed: 0 });
            return received;
          }
          await output.truncate(0);
          received = 0;
          continue;
        } else if (RETRY_STATUS.has(response.status)) {
          await response.body?.cancel();
          throw new Transient(`Download failed with HTTP ${response.status}`);
        } else {
          throw new Error(`Download failed with HTTP ${response.status}`);
        }
        const etag = response.headers.get('ETag');
        validator =
          etag && !etag.startsWith('W/')
            ? etag
            : (response.headers.get('Last-Modified') ?? validator);
        if (!response.body) throw new Error('Missing download body');

        let previous = received;
        let since = performance.now();
        const progress = (speed: number, fraction: number) =>
          this.report({
            speed,
            size: index + 1 === count && size ? completed + size : 0,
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
        if (size && received !== size)
          throw new Transient('Incomplete HTTP download');
        await progress(0, 1);
        return received;
      } catch (error) {
        // A pause or cancel aborted it; the loop waits or stops.
        if (request.signal.aborted && !(error instanceof Transient)) continue;
        request.abort();
        if (!(error instanceof Transient)) throw error;
        // Progress since the last failure earns a fresh set of retries.
        failures = received > before ? 1 : failures + 1;
        if (failures > RETRIES) throw error;
        await this.report({ speed: 0 });
        await this.backoff(1000 * 2 ** (failures - 1));
      }
    }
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

export const directEngines = (
  roots: DownloadRoots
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
            const transfer = new Transfer(roots, (patch) =>
              Effect.runPromise(downloads.report(id, patch))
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
      }).pipe(
        Context.add(DownloadControl, {
          pause: (id) => control(id, 'pause'),
          resume: (id) => control(id, 'resume'),
          cancel: (id) => control(id, 'cancel'),
        })
      );
    })
  );
