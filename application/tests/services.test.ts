import { Database as Sqlite } from 'bun:sqlite';
import { beforeAll, describe, expect, mock, test } from 'bun:test';
import * as path from 'node:path';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { Effect } from 'effect';
import { AppDatabase } from '../src/lib/database/database.js';

// The live layer imports the database opener, which imports `electron`.
mock.module('electron', () => ({
  app: { isPackaged: false, getAppPath: () => process.cwd() },
}));

let AppServicesTest: typeof import('../src/electron/services/index.js').AppServicesTest;
let Database: typeof import('../src/electron/services/index.js').Database;
let Settings: typeof import('../src/electron/services/index.js').Settings;

beforeAll(async () => {
  ({ AppServicesTest, Database, Settings } = await import(
    '../src/electron/services/index.js'
  ));
});

const migrations = path.join(import.meta.dir, '../drizzle');
const services = () =>
  AppServicesTest(new AppDatabase(drizzle(new Sqlite(':memory:')), migrations));

describe('application services', () => {
  test('Settings reads and writes the profile database', async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const settings = yield* Settings;
        yield* settings.setAddons(['git@a/b']);
        return {
          addons: yield* settings.addons,
          tool: yield* settings.steamCompatibilityTool,
        };
      }).pipe(Effect.provide(services()))
    );
    expect(result).toEqual({
      addons: ['git@a/b'],
      tool: 'proton_experimental',
    });
  });

  test('a throwing database call surfaces as DatabaseError', async () => {
    const broken = new Proxy({} as AppDatabase, {
      get: () => () => {
        throw new Error('disk on fire');
      },
    });
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Database).settings.get;
      }).pipe(Effect.flip, Effect.provide(AppServicesTest(broken)))
    );
    expect(error._tag).toBe('DatabaseError');
    expect(error.operation).toBe('settings.get');
    expect(error.message).toBe('disk on fire');
  });
});
