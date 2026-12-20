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
import { Cause, Context, Data, Effect, Exit, Layer, Option } from 'effect';
import { HOST_EXIT, type HostExitCode } from '../lib/host-exit';
import { dataDirectory } from './paths';
import { lockProfile, profileReplaced } from './profile-lock';
import { hostServices } from './runtime';
import { beginShutdown, withinShutdown } from './shutdown';

type SocketData = { message?: (text: string) => void; close?: () => void };

/** A startup failure a restart would only repeat; exits with `code`. */
class Fatal extends Data.TaggedError('Fatal')<{
  readonly code: HostExitCode;
  readonly message: string;
}> {}

const fatal =
  (code: HostExitCode) =>
  (cause: unknown): Fatal =>
    new Fatal({
      code,
      message: cause instanceof Error ? cause.message : String(cause),
    });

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
  yield* Effect.try({
    try: () => mkdirSync(directory, { recursive: true, mode: 0o700 }),
    catch: fatal(HOST_EXIT.unwritable),
  });
  const roots = process.argv.slice(2).map((root) => resolve(root));
  for (const root of roots) {
    if (!statSync(root).isDirectory())
      throw new Error(`Not a game directory: ${root}`);
  }

  const token = randomBytes(32).toString('hex');
  const file = join(directory, 'client.json');
  // Reserve the profile before touching storage or starting addons. Publish
  // the endpoint once startup and recovery work is scheduled; addons start
  // (and restored ones set up) in the background.
  yield* lockProfile(directory).pipe(
    Effect.mapError(fatal(HOST_EXIT.profileLocked))
  );
  // Holding the lock means any client.json is a dead host's.
  rmSync(file, { force: true });
  const services = yield* Layer.build(hostServices(directory, roots)).pipe(
    Effect.catchTag('DatabaseError', (error) =>
      Effect.fail(fatal(HOST_EXIT.database)(error))
    )
  );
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
  // Not awaited: the connections' finalizers close their sockets first, and
  // once the server has closed one, Bun never resolves `stop`'s promise (the
  // server still stops).
  yield* Effect.addFinalizer(() => Effect.sync(() => void listener.stop(true)));

  const url = `ws://127.0.0.1:${listener.port}/client`;
  const credentials = JSON.stringify({ url, token, hostPid: process.pid });
  yield* Effect.try({
    try: () => writeFileSync(file, credentials, { mode: 0o600, flag: 'wx' }),
    catch: fatal(HOST_EXIT.unwritable),
  });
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
    // Launched by the desktop shell: its stdin pipe closes when the shell
    // asks for a stop or dies, so an orphan never keeps the profile locked.
    // (Signals can't do this on Windows, where SIGTERM is TerminateProcess.)
    // Signals are the shell's to handle: Steam stopping a game signals the
    // whole tree, and the shell holds its quit for the game's hooks first.
    if (process.env.OGI_SHELL_PIPE === '1') {
      process.on('SIGINT', () => {});
      process.on('SIGTERM', () => {});
      process.stdin.once('end', stop);
      process.stdin.once('close', stop);
      process.stdin.resume();
    } else {
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    }
  });
  // Running games end and their post-launch hooks back up saves before the
  // addons stop; they get what the shell's kill leaves (game deletions share
  // it, see `shutdown.ts`).
  yield* beginShutdown;
  const idle = yield* withinShutdown(Context.get(services, Launcher).idle);
  if (Option.isNone(idle))
    console.error(
      'A game or its post-launch hooks were still running after 25s; stopping anyway, so a save backup may be incomplete.'
    );
});

const exit = await Effect.runPromiseExit(Effect.scoped(run));
// The host is done once `run` is: exit explicitly, so a leftover handle (the
// stdin read, an addon's pipe) never keeps a stopped host alive.
if (Exit.isFailure(exit)) {
  const failure = Cause.failureOption(exit.cause).pipe(
    Option.filter((error) => error instanceof Fatal)
  );
  console.error(
    Option.isSome(failure) ? failure.value.message : Cause.pretty(exit.cause)
  );
  process.exit(Option.isSome(failure) ? failure.value.code : 1);
}
process.exit(0);
