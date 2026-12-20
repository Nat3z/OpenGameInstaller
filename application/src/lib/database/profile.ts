import { isAbsolute, resolve } from 'node:path';
import { isUnsafeDownloadLocation } from '@ogi-sdk/core';
import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import type { AppDatabase } from './database.js';
import { importLegacyState } from './legacy-import.js';

export const DATABASE_FILENAME = 'ogi.sqlite';

const logger = createLogger(LOGGER_PREFIXES.electron);

/** Startup shared by every process that opens a profile's database. */
export function prepareProfile(directory: string, database: AppDatabase): void {
  importLegacyState(directory, database);
  // The renderer used to resolve `./downloads` against the data dir; pin it so
  // every process agrees and path guards can require absolute paths. A
  // location broad enough to cover home or app data (only reachable through
  // older versions) falls back to the default folder.
  const { fileDownloadLocation } = database.getSettings();
  const pinned = resolve(directory, fileDownloadLocation);
  if (isUnsafeDownloadLocation(pinned, directory)) {
    logger.sync.warn(
      `[database] Download location ${pinned} is too broad; using the default`
    );
    database.updateSettings({
      fileDownloadLocation: resolve(directory, 'downloads'),
    });
  } else if (!isAbsolute(fileDownloadLocation)) {
    database.updateSettings({ fileDownloadLocation: pinned });
  }
}
