import { afterEach, expect, jest, test } from 'bun:test';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Downloads, DownloadsLive, Engines } from '@ogi-sdk/core';
import type { Socket } from 'bun';
import { Effect, Fiber, Layer, Stream } from 'effect';
import { directEngines, identityOf, partOf } from './engines';

const body = Buffer.from('0123456789'.repeat(1000));
let root: string;
let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => {
  server?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const ETAG = '"v2"';

/**
 * Serves `body` as version `ETAG`, honouring Range (unless `ranges` is off)
 * only when If-Range still names it (unless `ifRange` is off).
 */
const serve = (ranges: boolean, seen: (string | null)[], ifRange = true) => {
  server = Bun.serve({
    port: 0,
    fetch: (request) => {
      const range = request.headers.get('Range');
      seen.push(range && `${range} ${request.headers.get('If-Range')}`);
      const from = Number(/^bytes=(\d+)-$/.exec(range ?? '')?.[1]);
      const headers = { ETag: ETAG };
      if (
        !ranges ||
        !range ||
        Number.isNaN(from) ||
        (ifRange && request.headers.get('If-Range') !== ETAG)
      )
        return new Response(body, { headers });
      if (from >= body.length)
        return new Response(null, {
          status: 416,
          headers: { ...headers, 'Content-Range': `bytes */${body.length}` },
        });
      return new Response(body.subarray(from), {
        status: 206,
        headers: {
          ...headers,
          'Content-Range': `bytes ${from}-${body.length - 1}/${body.length}`,
        },
      });
    },
  });
  return `http://127.0.0.1:${server.port}/game.bin`;
};

const download = (link: string, path: string) =>
  Effect.runPromise(
    Effect.flatMap(Engines, (engines) =>
      engines.direct([{ link, path }]).pipe(Effect.flatMap((d) => d.done))
    ).pipe(
      Effect.provide(
        directEngines(async () => [root]).pipe(Layer.provide(DownloadsLive))
      ),
      Effect.scoped
    )
  );

/** What a shutdown mid-download leaves: a part and, maybe, its identity. */
const leftover = (identity?: string, bytes = body.subarray(0, 4000)) => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ogi-engine-')));
  const target = join(root, 'game.bin');
  writeFileSync(partOf(target), bytes);
  if (identity !== undefined) writeFileSync(identityOf(target), identity);
  return target;
};

const finished = (target: string) => {
  expect(readFileSync(target).equals(body)).toBe(true);
  expect(readdirSync(root)).toEqual(['game.bin']);
};

for (const ranges of [true, false])
  test(`a leftover part ${ranges ? 'resumes with If-Range' : 'restarts when the server ignores ranges'}`, async () => {
    const target = leftover(ETAG);
    const seen: (string | null)[] = [];
    expect(await download(serve(ranges, seen), target)).toEqual({
      _tag: 'Completed',
    });
    expect(seen).toEqual([`bytes=4000- ${ETAG}`]);
    finished(target);
  });

test('a server sending partial ranges is asked for the rest until done', async () => {
  const target = leftover(ETAG);
  const seen: string[] = [];
  const CHUNK = 2500;
  server = Bun.serve({
    port: 0,
    fetch: (request) => {
      const from = Number(
        /^bytes=(\d+)-$/.exec(request.headers.get('Range') ?? '')?.[1]
      );
      seen.push(String(from));
      // Spec-legal: fewer bytes than asked for, the range saying which.
      const end = Math.min(from + CHUNK, body.length) - 1;
      return new Response(body.subarray(from, end + 1), {
        status: 206,
        headers: {
          ETag: ETAG,
          'Content-Range': `bytes ${from}-${end}/${body.length}`,
        },
      });
    },
  });
  expect(
    await download(`http://127.0.0.1:${server.port}/game.bin`, target)
  ).toEqual({ _tag: 'Completed' });
  expect(seen).toEqual(['4000', '6500', '9000']);
  finished(target);
});

test('a range whose body runs past its end fails', async () => {
  const target = leftover(ETAG);
  server = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(body.subarray(4000), {
        status: 206,
        headers: {
          ETag: ETAG,
          'Content-Range': `bytes 4000-4999/${body.length}`,
        },
      }),
  });
  const outcome = await download(
    `http://127.0.0.1:${server.port}/game.bin`,
    target
  );
  expect(outcome._tag).toBe('Failed');
});

test('a part of a file that changed starts over', async () => {
  // Same length as the new file's prefix, different version.
  const target = leftover('"v1"');
  const seen: (string | null)[] = [];
  expect(await download(serve(true, seen), target)).toEqual({
    _tag: 'Completed',
  });
  expect(seen).toEqual(['bytes=4000- "v1"']);
  finished(target);
});

test('a part with no saved identity never resumes', async () => {
  const target = leftover();
  const seen: (string | null)[] = [];
  expect(await download(serve(true, seen), target)).toEqual({
    _tag: 'Completed',
  });
  expect(seen).toEqual([null]);
  finished(target);
});

test('a 416 completes only for the same file, not on length alone', async () => {
  const complete = leftover(ETAG, body);
  expect(await download(serve(true, []), complete)).toEqual({
    _tag: 'Completed',
  });
  finished(complete);
  server?.stop(true);
  rmSync(root, { recursive: true, force: true });

  // A server that ignores If-Range answers 416 for any part that long.
  const stale = leftover('"v1"', Buffer.alloc(body.length));
  const seen: (string | null)[] = [];
  expect(await download(serve(true, seen, false), stale)).toEqual({
    _tag: 'Completed',
  });
  expect(seen).toEqual([`bytes=${body.length}- "v1"`, null]);
  finished(stale);
});

test('a bandwidth limit paces the download', async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ogi-engine-')));
  const target = join(root, 'game.bin');
  const started = performance.now();
  await Effect.runPromise(
    Effect.flatMap(Engines, (engines) =>
      engines
        .direct([{ link: serve(true, []), path: target }])
        .pipe(Effect.flatMap((d) => d.done))
    ).pipe(
      Effect.provide(
        // The whole body at 4x its size per second: about 250ms.
        directEngines(
          async () => [root],
          async () => body.length * 4
        ).pipe(Layer.provide(DownloadsLive))
      ),
      Effect.scoped
    )
  );
  expect(performance.now() - started).toBeGreaterThan(200);
  finished(target);
});

/**
 * Waits until the part of `target` holds `size` bytes, or `client` is gone.
 * Bun 1.5 discards body bytes still unread when a connection drops, so a mock
 * that hangs up right after sending may deliver nothing at all.
 */
const partHolds = async (
  client: Socket,
  target: string,
  size: number
): Promise<void> => {
  while (
    client.readyState > 0 &&
    statSync(partOf(target), { throwIfNoEntry: false })?.size !== size
  )
    await new Promise<void>((resolve) => setImmediate(resolve));
};

test('a server dropping every attempt without a validator runs out of retries', async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ogi-engine-')));
  const target = join(root, 'game.bin');
  let attempts = 0;
  // Promises the whole body, sends the same first bytes, then hangs up.
  const socket = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      async data(client) {
        attempts++;
        client.write(
          `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n`
        );
        // The part starts over before it takes this attempt's bytes.
        await partHolds(client, target, 0);
        client.write(body.subarray(0, 100));
        await partHolds(client, target, 100);
        client.end();
      },
    },
  });
  jest.useFakeTimers();
  try {
    const outcome = download(
      `http://127.0.0.1:${socket.port}/game.bin`,
      target
    );
    let settled = false;
    outcome.finally(() => (settled = true));
    // Skips each backoff; a restart that re-earned retries never settles.
    while (!settled && attempts < 20) {
      await new Promise((resolve) => setImmediate(resolve));
      jest.advanceTimersByTime(60_000);
    }
    expect(settled).toBe(true);
    expect((await outcome)._tag).toBe('Failed');
    expect(attempts).toBe(6);
  } finally {
    jest.useRealTimers();
    socket.stop(true);
  }
});

test('a dropped download without a validator resumes within the transfer', async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ogi-engine-')));
  const target = join(root, 'game.bin');
  const seen: (string | undefined)[] = [];
  // No ETag or Last-Modified. The first answer hangs up halfway; the next
  // honours the range.
  const socket = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      async data(client, data) {
        const range = /range: bytes=(\d+)-/i.exec(String(data))?.[1];
        seen.push(range);
        if (range === undefined) {
          client.write(
            Buffer.concat([
              Buffer.from(
                `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n`
              ),
              body.subarray(0, 4000),
            ])
          );
          await partHolds(client, target, 4000);
          client.end();
          return;
        }
        const from = Number(range);
        client.end(
          Buffer.concat([
            Buffer.from(
              `HTTP/1.1 206 Partial Content\r\nContent-Range: bytes ${from}-${body.length - 1}/${body.length}\r\nContent-Length: ${body.length - from}\r\n\r\n`
            ),
            body.subarray(from),
          ])
        );
      },
    },
  });
  try {
    expect(
      await download(`http://127.0.0.1:${socket.port}/game.bin`, target)
    ).toEqual({ _tag: 'Completed' });
    expect(seen).toEqual([undefined, '4000']);
    finished(target);
  } finally {
    socket.stop(true);
  }
});

test('a part without a validator resumes after a restart at the same size', async () => {
  const target = leftover(`\n${body.length}`);
  const seen: (string | null)[] = [];
  server = Bun.serve({
    port: 0,
    fetch: (request) => {
      const range = request.headers.get('Range');
      seen.push(range);
      const from = Number(/^bytes=(\d+)-$/.exec(range ?? '')?.[1]);
      return new Response(body.subarray(from), {
        status: 206,
        headers: {
          'Content-Range': `bytes ${from}-${body.length - 1}/${body.length}`,
        },
      });
    },
  });
  expect(
    await download(`http://127.0.0.1:${server.port}/game.bin`, target)
  ).toEqual({ _tag: 'Completed' });
  expect(seen).toEqual(['bytes=4000-']);
  finished(target);
});

test('only a trusted file may land outside the download roots', async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ogi-engine-')));
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'ogi-elsewhere-')));
  try {
    const link = serve(true, []);
    const path = join(elsewhere, 'patch.bin');
    const run = (trusted?: boolean) =>
      Effect.runPromise(
        Effect.flatMap(Engines, (engines) =>
          engines
            .direct([{ link, path, trusted }])
            .pipe(Effect.flatMap((d) => d.done))
        ).pipe(
          Effect.provide(
            directEngines(async () => [root]).pipe(Layer.provide(DownloadsLive))
          ),
          Effect.scoped
        )
      );
    // It would fail the same way on every resume, so it never parks.
    expect(await run()).toMatchObject({ _tag: 'Failed', retryable: false });
    expect(await run(true)).toEqual({ _tag: 'Completed' });
    expect(readFileSync(path).equals(body)).toBe(true);
    expect(readdirSync(elsewhere)).toEqual(['patch.bin']);
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test('a dead link fails as not retryable', async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ogi-engine-')));
  server = Bun.serve({
    port: 0,
    fetch: () => new Response('gone', { status: 404 }),
  });
  expect(
    await download(`http://127.0.0.1:${server.port}/x`, join(root, 'x'))
  ).toEqual({
    _tag: 'Failed',
    error: 'Download failed with HTTP 404',
    retryable: false,
  });
});

test('a multi-file download reports its whole size from the first file', async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ogi-engine-')));
  const link = serve(true, []);
  const sizes = await Effect.runPromise(
    Effect.gen(function* () {
      const { updates } = yield* (yield* Downloads).watch;
      const sizes: number[] = [];
      const seen = yield* updates.pipe(
        Stream.runForEach((change) =>
          Effect.sync(() => {
            if (change._tag === 'Upsert' && change.download.size)
              sizes.push(change.download.size);
          })
        ),
        Effect.fork
      );
      const engines = yield* Engines;
      const started = yield* engines.direct([
        { link, path: join(root, 'a.bin') },
        { link, path: join(root, 'b.bin') },
      ]);
      expect(yield* started.done).toEqual({ _tag: 'Completed' });
      yield* Fiber.interrupt(seen);
      return sizes;
    }).pipe(
      Effect.provide(
        directEngines(async () => [root]).pipe(
          Layer.provideMerge(DownloadsLive)
        )
      ),
      Effect.scoped
    )
  );
  expect(sizes[0]).toBe(body.length * 2);
});

test('a part an earlier run finished is never fetched again', async () => {
  const target = leftover(`\n${body.length}`, body);
  server = Bun.serve({
    port: 0,
    fetch: () => new Response('expired', { status: 403 }),
  });
  expect(
    await download(`http://127.0.0.1:${server.port}/game.bin`, target)
  ).toEqual({ _tag: 'Completed' });
  finished(target);
});

test('an update keeps the file it replaces until it is discarded', async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ogi-engine-')));
  const path = join(root, 'game.bin');
  const original = join(root, '.ogi-old-x-0');
  writeFileSync(path, 'installed');
  const files = [{ link: serve(true, []), path, original }];
  await Effect.runPromise(
    Effect.gen(function* () {
      const engines = yield* Engines;
      const run = engines
        .direct(files)
        .pipe(Effect.flatMap((started) => started.done));
      // Downloaded again (a crash before its record moved on), the first
      // attempt's file must not take the original's place.
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(yield* run).toEqual({ _tag: 'Completed' });
        expect(readFileSync(path).equals(body)).toBe(true);
        expect(readFileSync(original, 'utf8')).toBe('installed');
        expect(readdirSync(root).sort()).toEqual(['.ogi-old-x-0', 'game.bin']);
      }
      // The second finds nothing set aside and leaves the target alone.
      for (let attempt = 0; attempt < 2; attempt++) {
        yield* engines.discard(files);
        expect(readFileSync(path, 'utf8')).toBe('installed');
        expect(readdirSync(root)).toEqual(['game.bin']);
      }
    }).pipe(
      Effect.provide(
        directEngines(async () => [root]).pipe(Layer.provide(DownloadsLive))
      ),
      Effect.scoped
    )
  );
});
