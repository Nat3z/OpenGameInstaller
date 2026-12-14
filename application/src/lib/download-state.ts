import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { SearchResult, SetupCommandData } from '@ogi-sdk/connect';
import { type DownloadRecord, paths } from '@ogi-sdk/core';

// Download and recovery records are shared by the renderer (live state) and
// the main process (persistence), so they live outside both trees.

export type DownloadProcessingPhase =
  | 'Merging chunks'
  | 'Moving files'
  | 'Extracting archive';

export type DownloadStatusAndInfo = SearchResult & {
  appID: number;
  id: string;
  status:
    | 'downloading'
    | 'merging'
    | 'paused'
    | 'completed'
    | 'error'
    | 'setup-complete'
    | 'rd-downloading'
    | 'seeding'
    | 'redistr-downloading'
    | 'requesting'
    | 'installing-redistributables';
  progress: number;
  processingPhase?: DownloadProcessingPhase;
  error?: string;
  usedDebridService?:
    | 'realdebrid'
    | 'alldebrid'
    | 'torbox'
    | 'premiumize'
    | 'none';
  downloadPath: string;
  files: {
    name: string;
    /** Exact resolved target path used by the download backend. */
    path?: string;
    downloadURL: string;
    headers?: Record<string, string>;
  }[];
  downloadSpeed: number;
  downloadSize: number;
  addonSource: string;
  capsuleImage: string;
  coverImage: string;
  ratio?: number;
  storefront: string;
  part?: number;
  totalParts?: number;
  queuePosition?: number;
  // Additional properties for resume functionality
  originalDownloadURL?: string;
  originalFiles?: DownloadStatusAndInfo['files'];
  pausedAt?: number;
  // Update-specific properties
  isUpdate?: boolean;
  updateVersion?: string;
  clearOldFilesBeforeUpdate?: boolean;
  // Manifest data from the search result, passed to the setup handler
  manifest?: Record<string, unknown>;
  // Raw file download enqueued by an addon via addon.download(); skips the setup phase
  isAddonDownload?: boolean;
};

// Redistributable installation progress tracking
export type RedistributableInstall = {
  downloadId: string;
  appID: number;
  gameName: string;
  addonSource: string;
  redistributables: Array<{
    name: string;
    path: string;
    status: 'pending' | 'installing' | 'completed' | 'failed';
  }>;
  overallProgress: number;
  isComplete: boolean;
  error?: string;
};

/** A resumable download, written whenever its live state changes. */
export interface PersistedDownload {
  id: string;
  updatedAt: number;
  downloadInfo: DownloadStatusAndInfo & { pipeline?: DownloadRecord };
  redistributableInstall?: RedistributableInstall;
}

/**
 * Core's records live in the existing `downloads` table, under the
 * `pipeline` key of `download_info`. The setup path guards already trust
 * that table's `downloadPath`, so recorded downloads stay writable.
 */
export const toPersistedDownload = (
  record: DownloadRecord
): PersistedDownload => ({
  id: record.id,
  updatedAt: record.updatedAt,
  downloadInfo: {
    ...record.request,
    id: record.id,
    appID: record.appID,
    status: record.error ? 'error' : 'paused',
    progress: 0,
    downloadPath: record.path,
    files: record.files.map((file) => ({
      name: file.path.split(/[/\\]/).pop() ?? '',
      path: file.path,
      downloadURL: file.link,
      headers: file.headers,
    })),
    downloadSpeed: 0,
    downloadSize: 0,
    capsuleImage: record.request.capsuleImage ?? '',
    coverImage: record.request.coverImage ?? '',
    pipeline: record,
  },
});

/** A setup that failed (or was interrupted) and can be retried from disk. */
export type FailedSetup = {
  id: string;
  timestamp: number;
  retryCount: number;
  downloadInfo: DownloadStatusAndInfo;
  setupData: SetupCommandData;
  error: string;
  should: 'call-addon' | 'call-unrar' | 'call-unzip';
};

/** The request part of a renderer-era row (everything but live state). */
const legacyRequest = (
  info: DownloadStatusAndInfo
): DownloadRecord['request'] => {
  const {
    id: _id,
    appID: _appID,
    status: _status,
    progress: _progress,
    processingPhase: _phase,
    error: _error,
    usedDebridService: _debrid,
    downloadPath: _path,
    files,
    downloadSpeed: _speed,
    downloadSize: _size,
    ratio: _ratio,
    part: _part,
    totalParts: _totalParts,
    queuePosition: _queuePosition,
    originalDownloadURL,
    originalFiles,
    pausedAt: _pausedAt,
    isUpdate: _isUpdate,
    updateVersion: _updateVersion,
    isAddonDownload: _isAddonDownload,
    ...request
  } = info;
  // A direct download's `files` were its request too (setup reads their
  // names); a debrid one's `originalFiles` were, when it had them.
  const requestFiles =
    originalFiles ?? (info.downloadType === 'direct' ? files : undefined);
  return {
    ...request,
    ...(originalDownloadURL ? { downloadURL: originalDownloadURL } : {}),
    ...(requestFiles ? { files: requestFiles } : {}),
  } as DownloadRecord['request'];
};

/**
 * Where a renderer-era file entry wrote: its saved path when that stays
 * inside the download's folder, else the folder plus its sanitized name
 * (entries from before per-file paths only had a name).
 */
const legacyFilePath = (
  folder: string,
  file: DownloadStatusAndInfo['files'][number]
): string => {
  if (file.path) {
    const target = resolve(folder, file.path);
    const child = relative(folder, target);
    if (
      child &&
      !isAbsolute(child) &&
      child !== '..' &&
      !child.startsWith(`..${sep}`)
    )
      return target;
  }
  return join(folder, paths.sanitizeSegment(file.name));
};

/**
 * A renderer-era `downloadPath`, a folder always ending in a separator. A
 * single-file download saved its file's path; folders were saved with or
 * without the separator, so a bare one naming none of its files is a folder.
 */
const legacyPath = (info: DownloadStatusAndInfo): string => {
  const path = info.downloadPath;
  const name = paths.nameOf(path);
  return /[/\\]$/.test(path) ||
    info.files.length === 0 ||
    info.files.some((file) => file.name === name)
    ? path
    : `${path}/`;
};

/** A renderer-era record, picked up where it was left. */
const fromLegacy = (
  info: DownloadStatusAndInfo,
  step: DownloadRecord['step'],
  extra: Partial<DownloadRecord> = {}
): DownloadRecord => ({
  id: info.id,
  appID: info.appID,
  request: legacyRequest(info),
  update:
    info.isUpdate && info.updateVersion
      ? { version: info.updateVersion }
      : undefined,
  path: legacyPath(info),
  files: info.files.map((file) => ({
    link: file.downloadURL,
    path: legacyFilePath(paths.folderOf(legacyPath(info)), file),
    headers: file.headers,
  })),
  debrid:
    info.usedDebridService && info.usedDebridService !== 'none'
      ? info.usedDebridService
      : undefined,
  step,
  part: info.part,
  retryCount: 0,
  updatedAt: Date.now(),
  ...extra,
});

const legacyStep: Record<FailedSetup['should'], DownloadRecord['step']> = {
  'call-addon': 'setup',
  'call-unrar': 'extract-rar',
  'call-unzip': 'extract-zip',
};

/**
 * Core's records from the `downloads` and `failed_setups` tables. Rows from
 * before the pipeline still show up: a download as paused (it resumes by
 * downloading again), a failed setup as a failed setup. A failed update
 * whose folder still has its backup (`hasBackup`: an `old_files` inside)
 * gets it back as `staged`, so dismissing it restores the old install.
 */
export const toDownloadRecords = (
  rows: readonly PersistedDownload[],
  failed: readonly FailedSetup[],
  hasBackup: (folder: string) => boolean = () => false
): DownloadRecord[] => {
  const records = rows.flatMap((row): DownloadRecord[] => {
    const info = row.downloadInfo;
    if (info.pipeline) return [info.pipeline];
    // Raw addon downloads never had a setup; nothing to resume into.
    if (info.isAddonDownload || info.status === 'setup-complete') return [];
    // The game is installed; only its redistributables were running. Pick up
    // there (keeping a failure for retry), not with a fresh download.
    const redist = row.redistributableInstall;
    if (redist || info.status === 'installing-redistributables')
      return [fromLegacy(info, 'redistributables', { error: redist?.error })];
    return [fromLegacy(info, 'download')];
  });
  // A retried legacy setup was saved as a pipeline row; that one wins.
  const known = new Set(records.map((record) => record.id));
  return [
    ...records,
    ...failed
      .filter((setup) => !known.has(setup.id))
      .map((setup) => {
        // The renderer staged in the download's folder; a torrent's path may
        // have moved into its content root since.
        const staged = setup.downloadInfo.isUpdate
          ? [legacyPath(setup.downloadInfo), setup.setupData.path]
              .filter((path): path is string => Boolean(path))
              .map(paths.folderOf)
              .find(hasBackup)
          : undefined;
        return fromLegacy(setup.downloadInfo, legacyStep[setup.should], {
          path: setup.setupData.path,
          staged,
          error: setup.error,
          retryCount: setup.retryCount,
          updatedAt: setup.timestamp,
        });
      }),
  ];
};
