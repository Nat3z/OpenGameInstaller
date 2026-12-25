import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DownloadControl,
  Downloads,
  DownloadsLive,
  Engines,
} from '@ogi-sdk/core';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { directEngines, partOf } from '../src/bun/engines';

const host = (root: string) =>
  ManagedRuntime.make(
    directEngines(async () => [root]).pipe(Layer.provideMerge(DownloadsLive))
  );

let root: string;
let runtime: ReturnType<typeof host>;
let server: ReturnType<typeof Bun.serve>;
let requests: Headers[];
const first = 'a'.repeat(65536);
const last = 'done';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ogi-http-'));
  runtime = host(root);
  requests = [];
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push(request.headers);
      if (path === '/error') return new Response(null, { status: 404 });
      if (path === '/small') return new Response('small');
      if (request.headers.has('Range')) {
        if (path === '/changed') return new Response('replacement');
        return new Response(last, {
          status: 206,
          headers: {
            'Content-Range': `bytes ${first.length}-${first.length + last.length - 1}/${first.length + last.length}`,
          },
        });
      }
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(first));
          },
        }),
        { headers: { ETag: '"v1"' } }
      );
    },
  });
});

afterEach(async () => {
  await runtime.dispose();
  await server.stop(true);
  await rm(root, { recursive: true, force: true });
});

const file = (name: string) => ({
  link: new URL(name, server.url).href,
  path: join(root, name),
});

for (const name of ['range', 'changed', 'cancel']) {
  test(`paused transfer handles ${name}`, async () => {
    const { path } = file(name);
    const engines = await runtime.runPromise(Engines);
    const control = await runtime.runPromise(DownloadControl);
    const downloads = await runtime.runPromise(Downloads);
    const { id, done } = await runtime.runPromise(engines.direct([file(name)]));
    await runtime.runPromise(
      Effect.promise(async (signal) => {
        while (!signal.aborted) {
          const part = await stat(partOf(path)).catch(() => null);
          if (part?.size === first.length) return;
          await Bun.sleep(10);
        }
      }).pipe(Effect.timeout('2 seconds'))
    );
    await runtime.runPromise(control.pause(id));
    expect((await runtime.runPromise(downloads.get(id)))?.status).toBe(
      'paused'
    );
    if (name === 'cancel') {
      await runtime.runPromise(control.cancel(id));
      expect(await runtime.runPromise(done)).toEqual({ _tag: 'Cancelled' });
      expect(await readdir(root)).toEqual([]);
      return;
    }
    await runtime.runPromise(control.resume(id));
    expect(await runtime.runPromise(done)).toEqual({ _tag: 'Completed' });
    expect(requests[1]?.get('Range')).toBe(`bytes=${first.length}-`);
    expect(requests[1]?.get('If-Range')).toBe('"v1"');
    expect(await Bun.file(path).text()).toBe(
      name === 'range' ? first + last : 'replacement'
    );
    expect((await runtime.runPromise(downloads.get(id)))?.progress).toBe(1);
  });
}

test('a failed part leaves the original files intact', async () => {
  const engines = await runtime.runPromise(Engines);
  await Bun.write(file('small').path, 'existing');
  const files = [file('small'), file('error')];
  const { done } = await runtime.runPromise(engines.direct(files));
  expect((await runtime.runPromise(done))._tag).toBe('Failed');
  expect(await Bun.file(file('small').path).text()).toBe('existing');
  // Only parts stay, for a resume.
  expect(
    (await readdir(root)).filter((name) => !name.includes('.ogi-part'))
  ).toEqual(['small']);
  // No longer running, so a cancel discards them by their targets.
  await runtime.runPromise(engines.discard(files));
  expect(await readdir(root)).toEqual(['small']);
});

test('a symlinked parent cannot redirect a download outside the root', async () => {
  await symlink(tmpdir(), join(root, 'link'), 'junction');
  const engines = await runtime.runPromise(Engines);
  const { done } = await runtime.runPromise(
    engines.direct([{ ...file('small'), path: join(root, 'link', 'outside') }])
  );
  expect((await runtime.runPromise(done))._tag).toBe('Failed');
  expect(requests).toHaveLength(0);
});

test('a target that cannot be replaced undoes the ones before it', async () => {
  const engines = await runtime.runPromise(Engines);
  const small = file('small');
  const fresh = { ...file('small'), path: join(root, 'fresh') };
  const blocked = { ...file('small'), path: join(root, 'blocked') };
  await Bun.write(small.path, 'existing');
  await mkdir(join(blocked.path, 'inside'), { recursive: true });
  const { done } = await runtime.runPromise(
    engines.direct([small, fresh, blocked])
  );
  expect((await runtime.runPromise(done))._tag).toBe('Failed');
  expect(await Bun.file(small.path).text()).toBe('existing');
  // A target that did not exist before is gone again, back in its part.
  expect(
    (await readdir(root)).filter((name) => !name.includes('.ogi-part')).sort()
  ).toEqual(['blocked', 'small']);
  expect(await Bun.file(partOf(fresh.path)).text()).toBe('small');
});
