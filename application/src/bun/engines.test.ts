import { afterEach, expect, test } from 'bun:test';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DownloadsLive, Engines } from '@ogi-sdk/core';
import { Effect, Layer } from 'effect';
import { directEngines, partOf } from './engines';

const body = Buffer.from('0123456789'.repeat(1000));
let root: string;
let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => {
  server?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

/** Serves `body`, honouring Range unless `ranges` is off. */
const serve = (ranges: boolean, seen: (string | null)[]) => {
  server = Bun.serve({
    port: 0,
    fetch: (request) => {
      const range = request.headers.get('Range');
      seen.push(range);
      const from = Number(/^bytes=(\d+)-$/.exec(range ?? '')?.[1]);
      if (!ranges || !range || Number.isNaN(from)) return new Response(body);
      return new Response(body.subarray(from), {
        status: 206,
        headers: {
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

for (const ranges of [true, false])
  test(`a leftover part ${ranges ? 'resumes with a range' : 'restarts when the server ignores ranges'}`, async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ogi-engine-')));
    const target = join(root, 'game.bin');
    // What a shutdown mid-download leaves behind.
    writeFileSync(partOf(target), body.subarray(0, 4000));
    const seen: (string | null)[] = [];

    expect(await download(serve(ranges, seen), target)).toEqual({
      _tag: 'Completed',
    });
    expect(seen).toEqual(['bytes=4000-']);
    expect(readFileSync(target).equals(body)).toBe(true);
    expect(readdirSync(root)).toEqual(['game.bin']);
  });
