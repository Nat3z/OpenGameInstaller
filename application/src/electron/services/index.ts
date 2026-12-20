import { Layer } from 'effect';
import {
  type Database,
  DatabaseLive,
  DatabaseTest,
} from '@/electron/services/database.js';
import { type Settings, SettingsLive } from '@/electron/services/settings.js';

export {
  Database,
  DatabaseTest,
  makeDatabase,
} from '@/electron/services/database.js';
export { Settings, SettingsLive } from '@/electron/services/settings.js';

/**
 * What the shell's own effects use: startup migrations and the image cache
 * read the profile before (and beside) the Bun host.
 */
export type AppServices = Database | Settings;

export const AppServicesLive: Layer.Layer<AppServices> = Layer.merge(
  DatabaseLive,
  SettingsLive.pipe(Layer.provide(DatabaseLive))
);

/** Same services over an injected database, for tests. */
export const AppServicesTest = (
  database: Parameters<typeof DatabaseTest>[0]
): Layer.Layer<AppServices> => {
  const databaseLayer = DatabaseTest(database);
  return Layer.merge(
    databaseLayer,
    SettingsLive.pipe(Layer.provide(databaseLayer))
  );
};
