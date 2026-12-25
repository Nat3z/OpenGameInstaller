import { expect, test } from 'bun:test';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { validateSettingsPatch } from './services';

const dataDir = join(tmpdir(), 'ogi-data');
const check = (fileDownloadLocation: string) =>
  Effect.runPromise(
    validateSettingsPatch({ fileDownloadLocation }, dataDir).pipe(
      Effect.isSuccess
    )
  );

test('download locations setup could wipe are rejected', async () => {
  expect(await check('games')).toBe(false);
  expect(await check(homedir())).toBe(false);
  expect(await check(join(dataDir, '..'))).toBe(false);
  expect(await check(join(homedir(), 'Games'))).toBe(true);
});
