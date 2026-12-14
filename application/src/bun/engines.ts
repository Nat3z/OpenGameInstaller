import { randomUUID } from 'node:crypto';
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  rename,
  rm,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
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
import { safePath } from './paths';

class Transfer {
  private request?: AbortController;
  private paused?: PromiseWithResolvers<void>;
  private cancelled = false;

  constructor(
    private readonly root: string,
    private readonly report: (patch: DownloadPatch) => Promise<void>
  ) {}

  async pause(): Promise<void> {
    if (this.paused || this.cancelled) return;
    this.paused = Promise.withResolvers<void>();
    this.request?.abort();
    await this.report({ status: 'paused', speed: 0 });
  }

  resume(): void {
    this.paused?.resolve();
    this.paused = undefined;
  }

  cancel(): void {
    this.cancelled = true;
    this.request?.abort();
    this.resume();
  }

  async run(files: readonly FileJob[]): Promise<EngineOutcome> {
    const staged = new Map<string, string>();
    /** Targets already swapped out, with where the original went. */
    const replaced = new Map<string, string>();
    let completedBytes = 0;
    try {
      if (!files.length) throw new Error('No files to download');
      for (const [index, file] of files.entries()) {
        const target = await safePath(this.root, file.path);
        if (staged.has(target)) throw new Error('Duplicate download filename');
        await mkdir(dirname(target), { recursive: true });
        const temp = join(dirname(target), `.ogi-${randomUUID()}.part`);
        const output = await open(temp, 'wx');
        staged.set(target, temp);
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
      if (this.cancelled) return { _tag: 'Cancelled' };
      for (const [target, temp] of staged) {
        if (this.cancelled) throw new Error('Cancelled');
        await safePath(this.root, temp);
        await safePath(this.root, target);
        const current = await lstat(target).catch(() => null);
        if (current && !current.isFile())
          throw new Error(`Not a file: ${target}`);
        if (current) {
          const backup = join(dirname(target), `.ogi-${randomUUID()}.bak`);
          await rename(target, backup);
          replaced.set(target, backup);
        }
        await rename(temp, target);
        staged.delete(target);
      }
      for (const backup of replaced.values()) await rm(backup, { force: true });
      replaced.clear();
      return { _tag: 'Completed' };
    } catch (cause) {
      return this.cancelled
        ? { _tag: 'Cancelled' }
        : { _tag: 'Failed', error: formatError(cause) };
    } finally {
      for (const [target, backup] of replaced)
        await rename(backup, target).catch(() => {});
      for (const temp of staged.values()) {
        await safePath(this.root, temp)
          .then((path) => rm(path, { force: true }))
          .catch(() => {});
      }
    }
  }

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

    let received = 0;
    let validator: string | null = null;
    for (;;) {
      while (this.paused) await this.paused.promise;
      if (this.cancelled) throw new Error('Cancelled');
      const request = new AbortController();
      this.request = request;
      // A range is safe only when the response still represents the same file.
      if (received && validator) {
        headers.set('Range', `bytes=${received}-`);
        headers.set('If-Range', validator);
      } else {
        headers.delete('Range');
        headers.delete('If-Range');
      }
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
          const etag = response.headers.get('ETag');
          validator =
            etag && !etag.startsWith('W/')
              ? etag
              : response.headers.get('Last-Modified');
        } else {
          throw new Error(`Download failed with HTTP ${response.status}`);
        }
        if (!response.body) throw new Error('Missing download body');

        let previous = received;
        let since = performance.now();
        const progress = (speed: number, fraction: number) =>
          this.report({
            speed,
            size: index + 1 === count && size ? completed + size : 0,
            progress: (index + fraction) / count,
          });
        for await (const chunk of response.body) {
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
          throw new Error('Incomplete HTTP download');
        size = received;
        await progress(0, 1);
        return received;
      } catch (error) {
        if (!request.signal.aborted) {
          request.abort();
          throw error;
        }
      }
    }
  }
}

export const directEngines = (
  root: string
): Layer.Layer<Engines | DownloadControl, never, Downloads> =>
  Layer.scopedContext(
    Effect.gen(function* () {
      const downloads = yield* Downloads;
      const active = new Map<
        string,
        { transfer: Transfer; done: Promise<EngineOutcome> }
      >();
      const cancel = (id: string) =>
        Effect.promise(async () => {
          const task = active.get(id);
          task?.transfer.cancel();
          await task?.done;
        });
      yield* Effect.addFinalizer(() =>
        Effect.forEach([...active.keys()], cancel, {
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
            const transfer = new Transfer(root, (patch) =>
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
