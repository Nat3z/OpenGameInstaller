import { Layer } from 'effect';
import { type AppDatabase, getDatabase } from '@/electron/database/index.js';
import { Database, makeDatabase } from '@/lib/database-service.js';

export * from '@/lib/database-service.js';

/** Production layer: the process-wide database opened on first use. */
export const DatabaseLive: Layer.Layer<Database> = Layer.succeed(
  Database,
  makeDatabase(getDatabase)
);

/** Test layer over a caller-supplied (usually in-memory) database. */
export const DatabaseTest = (database: AppDatabase): Layer.Layer<Database> =>
  Layer.succeed(
    Database,
    makeDatabase(() => database)
  );
