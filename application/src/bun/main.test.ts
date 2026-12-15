import { afterEach, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HOST_EXIT } from '../lib/host-exit';
import { Database, storage } from './storage';

let directory: string;
afterEach(() => rmSync(directory, { recursive: true, force: true }));

test('a shell-launched host stops gracefully once its stdin closes', async () => {
  directory = mkdtempSync(join(tmpdir(), 'ogi-host-'));
  const host = Bun.spawn(['bun', join(import.meta.dir, 'main.ts')], {
    env: { ...process.env, OGI_DIRECTORY: directory, OGI_SHELL_PIPE: '1' },
    stdin: 'pipe',
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const credentials = join(directory, 'client.json');
  for (let i = 0; i < 300 && !existsSync(credentials); i++) await Bun.sleep(50);
  expect(existsSync(credentials)).toBe(true);
  // What a crashed shell leaves: the OS closes the pipe.
  host.stdin.end();
  expect(await host.exited).toBe(0);
  // Finalizers ran: the endpoint is withdrawn, so the next host can start.
  expect(existsSync(credentials)).toBe(false);
}, 30_000);

test('a shell-launched host outlives SIGTERM and stops on stdin; a second one exits as locked', async () => {
  directory = mkdtempSync(join(tmpdir(), 'ogi-host-'));
  const spawn = () =>
    Bun.spawn(['bun', join(import.meta.dir, 'main.ts')], {
      env: { ...process.env, OGI_DIRECTORY: directory, OGI_SHELL_PIPE: '1' },
      stdin: 'pipe',
      stdout: 'ignore',
      stderr: 'ignore',
    });
  const host = spawn();
  const credentials = join(directory, 'client.json');
  for (let i = 0; i < 300 && !existsSync(credentials); i++) await Bun.sleep(50);
  expect(await spawn().exited).toBe(HOST_EXIT.profileLocked);
  // Steam stopping a game signals the whole tree: the shell, which holds
  // its quit for the game's hooks, stops the host through stdin instead.
  host.kill('SIGTERM');
  await Bun.sleep(500);
  expect(host.exitCode).toBeNull();
  host.stdin.end();
  expect(await host.exited).toBe(0);
}, 30_000);

test('the host publishes its endpoint before addon setup finishes', async () => {
  directory = mkdtempSync(join(tmpdir(), 'ogi-host-'));
  // A restored addon (no installation.log) whose setup never ends on its own.
  const addon = join(directory, 'slow-addon');
  mkdirSync(addon);
  writeFileSync(
    join(addon, 'addon.json'),
    JSON.stringify({
      author: 'me',
      scripts: { setup: 'touch setup-started && sleep 60', run: 'true' },
    })
  );
  await Effect.runPromise(
    Effect.flatMap(Database, (db) =>
      db.settings.update({ addons: [`local@${addon}`] })
    ).pipe(Effect.provide(storage(directory)), Effect.scoped)
  );
  const host = Bun.spawn(['bun', join(import.meta.dir, 'main.ts')], {
    env: { ...process.env, OGI_DIRECTORY: directory, OGI_SHELL_PIPE: '1' },
    stdin: 'pipe',
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const credentials = join(directory, 'client.json');
  for (let i = 0; i < 300 && !existsSync(credentials); i++) await Bun.sleep(50);
  expect(existsSync(credentials)).toBe(true);
  for (let i = 0; i < 100 && !existsSync(join(addon, 'setup-started')); i++)
    await Bun.sleep(50);
  expect(existsSync(join(addon, 'setup-started'))).toBe(true);
  expect(existsSync(join(addon, 'installation.log'))).toBe(false);
  // Stopping mid-setup still ends the host cleanly.
  host.stdin.end();
  expect(await host.exited).toBe(0);
}, 30_000);
