import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AddonsHandlers,
  DownloadsHandlers,
  EventsHandlers,
  findManifests,
  Launcher,
  LaunchHandlers,
  Library,
  LibraryHandlers,
  OGIServer,
  PipelineHandlers,
  PromptsHandlers,
  type ServerSocket,
} from '@ogi-sdk/core';
import { Context, Effect, Layer } from 'effect';
import { hostServices } from './runtime';

type SocketData = { message?: (text: string) => void; close?: () => void };

const listen = (serve: (socket: ServerSocket) => void) =>
  Bun.serve<SocketData, never>({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request, server) =>
      new URL(request.url).pathname === '/client' &&
      server.upgrade(request, { data: {} })
        ? undefined
        : new Response('Not found', { status: 404 }),
    websocket: {
      idleTimeout: 0,
      open(ws) {
        serve({
          send: (text) => ws.send(text),
          close: (code, reason) => ws.close(code, reason),
          onMessage: (listener) => {
            ws.data.message = listener;
          },
          onClose: (listener) => {
            ws.data.close = listener;
          },
        });
      },
      message: (ws, text) => ws.data.message?.(String(text)),
      close: (ws) => ws.data.close?.(),
    },
  });

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
};

const removeOwnedFile = (path: string, contents: string) =>
  Effect.addFinalizer(() =>
    Effect.try(() => {
      if (readFileSync(path, 'utf8') === contents) rmSync(path);
    }).pipe(Effect.ignore)
  );

const run = Effect.gen(function* () {
  const directory = resolve(
    process.env.OGI_DIRECTORY || join(homedir(), '.ogi', 'host')
  );
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const roots = process.argv.slice(2);
  if (!roots.length) {
    const games = join(directory, 'games');
    mkdirSync(games, { recursive: true, mode: 0o700 });
    roots.push(games);
  }
  for (const root of roots) {
    if (!statSync(root).isDirectory())
      throw new Error(`Not a game directory: ${root}`);
  }
  const manifests = yield* findManifests(roots);
  const games = manifests.map(({ game }) => game);
  if (new Set(games.map((game) => game.appID)).size !== games.length)
    throw new Error(
      'Duplicate app IDs in game folders. Select a single installation of each game.'
    );

  const token = randomBytes(32).toString('hex');
  const file = join(directory, 'client.json');
  // Reserve the profile before touching storage or starting addons. Publish
  // the endpoint only after all startup and recovery work has been scheduled.
  const lock = join(directory, 'host.pid');
  const pid = String(process.pid);
  if (existsSync(lock)) {
    const previous = Number(readFileSync(lock, 'utf8'));
    if (Number.isSafeInteger(previous) && previous > 0 && !alive(previous))
      rmSync(lock);
  }
  writeFileSync(lock, pid, { mode: 0o600, flag: 'wx' });
  yield* removeOwnedFile(lock, pid);
  if (existsSync(file)) {
    const { hostPid } = JSON.parse(readFileSync(file, 'utf8')) as {
      hostPid?: number;
    };
    if (
      !hostPid ||
      !Number.isSafeInteger(hostPid) ||
      hostPid <= 0 ||
      alive(hostPid)
    )
      throw new Error(
        'This profile belongs to another host. Choose a separate OGI_DIRECTORY.'
      );
    rmSync(file);
  }
  const services = yield* Layer.build(hostServices(directory, games));
  const server = yield* OGIServer.make({
    token,
    implementations: [
      AddonsHandlers,
      DownloadsHandlers,
      PipelineHandlers,
      LibraryHandlers,
      LaunchHandlers,
      EventsHandlers,
      PromptsHandlers,
    ],
  }).pipe(Effect.provide(services));
  const listener = listen(server.serve);
  yield* Effect.addFinalizer(() => Effect.promise(() => listener.stop(true)));

  const url = `ws://127.0.0.1:${listener.port}/client`;
  const credentials = JSON.stringify({ url, token, hostPid: process.pid });
  writeFileSync(file, credentials, { mode: 0o600, flag: 'wx' });
  yield* removeOwnedFile(file, credentials);
  const count = (yield* Context.get(services, Library).list).length;
  console.log(
    `OGI listening at ${url} · ${count} game${count === 1 ? '' : 's'} · OGI_DIRECTORY=${directory}`
  );
  yield* Effect.async<void>((resume) => {
    const stop = () => resume(Effect.void);
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  yield* Context.get(services, Launcher).idle.pipe(
    Effect.timeout('5 seconds'),
    Effect.ignore
  );
});

await Effect.runPromise(Effect.scoped(run));
