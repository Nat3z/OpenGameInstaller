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
  EventsHandlers,
  EventsLive,
  findManifests,
  LaunchHandlers,
  LibraryHandlers,
  OGIServer,
  PromptsHandlers,
  PromptsLive,
  type ServerSocket,
} from '@ogi-sdk/core';
import { Effect, Layer } from 'effect';
import { nativeLibrary } from './library';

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

const run = Effect.gen(function* () {
  const directory = resolve(
    process.env.OGI_DIRECTORY || join(homedir(), '.ogi', 'host')
  );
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
  const services = Layer.mergeAll(
    nativeLibrary(games),
    EventsLive,
    PromptsLive
  );
  const server = yield* OGIServer.make({
    token,
    implementations: [
      LibraryHandlers,
      LaunchHandlers,
      EventsHandlers,
      PromptsHandlers,
    ],
  }).pipe(Effect.provide(yield* Layer.build(services)));
  const listener = listen(server.serve);
  yield* Effect.addFinalizer(() => Effect.promise(() => listener.stop(true)));

  const url = `ws://127.0.0.1:${listener.port}/client`;
  const file = join(directory, 'client.json');
  const credentials = JSON.stringify({ url, token, hostPid: process.pid });
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  // A forced kill skips cleanup. Only reclaim credentials from a dead Bun
  // host, never a live host or a desktop profile.
  if (existsSync(file)) {
    const { hostPid } = JSON.parse(readFileSync(file, 'utf8')) as {
      hostPid?: number;
    };
    if (hostPid && Number.isSafeInteger(hostPid) && hostPid > 0) {
      try {
        process.kill(hostPid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') rmSync(file);
      }
    }
  }
  writeFileSync(file, credentials, { mode: 0o600, flag: 'wx' });
  yield* Effect.addFinalizer(() =>
    Effect.try(() => {
      if (readFileSync(file, 'utf8') === credentials) rmSync(file);
    }).pipe(Effect.ignore)
  );
  console.log(
    `OGI listening at ${url} · ${games.length} game${games.length === 1 ? '' : 's'} · OGI_DIRECTORY=${directory}`
  );
  yield* Effect.async<void>((resume) => {
    const stop = () => resume(Effect.void);
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
});

await Effect.runPromise(Effect.scoped(run));
