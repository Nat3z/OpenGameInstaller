import { randomBytes } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
  AddonHostHandlers,
  AddonsHandlers,
  DownloadsHandlers,
  EventsHandlers,
  GamesHandlers,
  Launcher,
  LaunchHandlers,
  Library,
  LibraryHandlers,
  OGIServer,
  PipelineHandlers,
  PromptsHandlers,
  type ServerSocket,
  SettingsHandlers,
  ToolsHandlers,
} from '@ogi-sdk/core';
import { Context, Effect, Layer } from 'effect';
import { dataDirectory } from './paths';
import { lockProfile, profileReplaced } from './profile-lock';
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

const removeOwnedFile = (path: string, contents: string) =>
  Effect.addFinalizer(() =>
    Effect.try(() => {
      if (readFileSync(path, 'utf8') === contents) rmSync(path);
    }).pipe(Effect.ignore)
  );

const run = Effect.gen(function* () {
  const directory = dataDirectory();
  // Private: the profile holds credentials (see storage.ts).
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const roots = process.argv.slice(2).map((root) => resolve(root));
  for (const root of roots) {
    if (!statSync(root).isDirectory())
      throw new Error(`Not a game directory: ${root}`);
  }

  const token = randomBytes(32).toString('hex');
  const file = join(directory, 'client.json');
  // Reserve the profile before touching storage or starting addons. Publish
  // the endpoint only after all startup and recovery work has been scheduled.
  yield* lockProfile(directory);
  // Holding the lock means any client.json is a dead host's.
  rmSync(file, { force: true });
  const services = yield* Layer.build(hostServices(directory, roots));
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
      AddonHostHandlers,
      GamesHandlers,
      SettingsHandlers,
      ToolsHandlers,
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
  // A deleted or replaced profile (rm -rf while running) would leave this
  // host writing to unlinked files next to a new host, so it stops instead.
  const replaced = profileReplaced(directory);
  yield* Effect.async<void>((resume) => {
    const stop = () => {
      clearInterval(watch);
      resume(Effect.void);
    };
    const watch = setInterval(() => {
      if (!replaced()) return;
      console.error('Profile directory was removed or replaced; stopping.');
      stop();
    }, 2000);
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    // Launched by the desktop shell: its stdin pipe closes when the shell
    // asks for a stop or dies, so an orphan never keeps the profile locked.
    // (Signals can't do this on Windows, where SIGTERM is TerminateProcess.)
    if (process.env.OGI_SHELL_PIPE === '1') {
      process.stdin.once('end', stop);
      process.stdin.once('close', stop);
      process.stdin.resume();
    }
  });
  // Post-launch hooks back up saves; the desktop shell waits 30s before
  // killing the host, so they get most of that.
  yield* Context.get(services, Launcher).idle.pipe(
    Effect.timeout('25 seconds'),
    Effect.ignore
  );
});

await Effect.runPromise(Effect.scoped(run));
