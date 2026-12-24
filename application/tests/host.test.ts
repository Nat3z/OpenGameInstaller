import { afterEach, beforeEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HOST_EXIT } from '../src/lib/host-exit.js';

const application = path.join(import.meta.dir, '..');
let root: string;
let profile: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ogi-shell-'));
  profile = path.join(root, 'profile');
  fs.mkdirSync(profile);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** Supervises `source` as the host; it logs each start's pid to `starts`. */
const shell = (source: string) => {
  const host = path.join(root, 'src', 'bun', 'main.ts');
  const starts = path.join(root, 'starts');
  fs.mkdirSync(path.dirname(host), { recursive: true });
  fs.writeFileSync(
    host,
    `import * as fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(starts)}, process.pid + '\\n');
const start = fs.readFileSync(${JSON.stringify(starts)}, 'utf8').trim().split('\\n').length;
const ready = () => fs.writeFileSync(
  ${JSON.stringify(path.join(profile, 'client.json'))},
  JSON.stringify({ url: 'ws://host', token: 'token', hostPid: process.pid })
);
const untilStopped = () => {
  process.stdin.once('end', () => process.exit(0));
  process.stdin.resume();
};
${source}`
  );
  const proc = Bun.spawn(
    [
      'bun',
      '--preload',
      path.join(import.meta.dir, 'fixtures/host-electron.ts'),
      path.join(import.meta.dir, 'fixtures/host-shell.ts'),
    ],
    {
      cwd: application,
      env: { ...process.env, TEST_APP: root, OGI_DIRECTORY: profile },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    }
  );
  return {
    proc,
    pids: (): number[] =>
      fs.existsSync(starts)
        ? fs.readFileSync(starts, 'utf8').trim().split('\n').map(Number)
        : [],
    output: async (): Promise<string> =>
      (
        await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ])
      ).join(''),
  };
};

test('a host that always crashes while starting is fatal, with its reason logged', async () => {
  const { output, pids } = shell(`throw new Error('unreadable config');`);
  const log = await output();
  expect(log).toContain(`fatal ${HOST_EXIT.crashing}`);
  expect(log).toContain('unreadable config');
  expect(pids()).toHaveLength(5);
}, 20_000);

/** Waits for start number `count`, checks it stays up, then quits the shell. */
const settlesAt = async (
  { proc, pids, output }: ReturnType<typeof shell>,
  count: number
): Promise<void> => {
  const log = output();
  for (let i = 0; i < 400 && pids().length < count; i++) await Bun.sleep(50);
  await Bun.sleep(500);
  proc.stdin.end();
  expect(await log).not.toContain('fatal');
  expect(pids()).toHaveLength(count);
};

test('a host that was ready restarts however often it crashes', async () => {
  // Never five failed starts in a row, but seven crashes in all.
  await settlesAt(
    shell(`if (start === 8) { ready(); untilStopped(); }
else { if (start === 3 || start === 4) ready(); process.exit(1); }`),
    8
  );
}, 20_000);

test('waiting for a held profile does not count as crashing', async () => {
  await settlesAt(
    shell(`if (start === 8) { ready(); untilStopped(); }
else process.exit(${HOST_EXIT.profileLocked});`),
    8
  );
}, 20_000);

test('a host that never gets ready is killed and fatal', async () => {
  const { output, pids } = shell('setInterval(() => {}, 1000);');
  expect(await output()).toContain(`fatal ${HOST_EXIT.hung}`);
  expect(pids()).toHaveLength(1);
  const alive = (): boolean => {
    try {
      return process.kill(pids()[0], 0);
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 20 && alive(); i++) await Bun.sleep(50);
  expect(alive()).toBe(false);
}, 20_000);
