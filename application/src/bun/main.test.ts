import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HOST_EXIT } from '../lib/host-exit';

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

test('SIGTERM stops a shell-launched host; a second one exits as locked', async () => {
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
  // stdin stays open: the signal alone must end it.
  host.kill('SIGTERM');
  expect(await host.exited).toBe(0);
}, 30_000);
