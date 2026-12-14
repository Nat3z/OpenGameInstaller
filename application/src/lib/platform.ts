import { basename } from 'node:path';
import { PlatformError } from '@ogi-sdk/errors';
import { findSteamCompatDataPath } from './steam-installation.js';

export const getHomeDir = (): string | null =>
  process.env.HOME || process.env.USERPROFILE || null;

/** Current OS username (e.g. "deck" on Steam Deck). */
export const getCurrentUsername = (): string | null => {
  if (process.env.USER) return process.env.USER;
  const home = getHomeDir();
  return home ? basename(home) : null;
};

export const getCompatDataDir = (steamAppId?: number): string => {
  const compatDataPath = findSteamCompatDataPath(steamAppId);
  if (compatDataPath) return compatDataPath;
  const homeDir = getHomeDir();
  if (!homeDir)
    throw new PlatformError({
      message: 'Home directory not found',
      platform: process.platform,
    });
  return `${homeDir}/.steam/steam/steamapps/compatdata`;
};

export const getProtonPrefixPath = (steamAppId: number): string =>
  `${getCompatDataDir(steamAppId)}/${steamAppId}/pfx`;

/**
 * What Steam and desktop shortcuts run to launch a game through OGI. The
 * desktop shell passes its own executable as `OGI_EXECUTABLE`, since the host
 * runs as a separate process.
 */
export const getOgiExecutablePath = (): string =>
  process.env.APPIMAGE || process.env.OGI_EXECUTABLE || process.execPath;
