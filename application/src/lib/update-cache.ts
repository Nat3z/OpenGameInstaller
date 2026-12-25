import semver from 'semver';

/**
 * The updater's per-version caches (`ogi-<version>-cache`) among `names`,
 * oldest first. Nothing else in temp counts, even if it starts with `ogi-`:
 * it may be a profile (OGI_DIRECTORY=/tmp/ogi-...).
 */
export const cachedAppUpdates = (names: readonly string[]): string[] =>
  names
    .flatMap((name) => {
      const version = name.match(/^ogi-(.+)-cache$/)?.[1];
      return version && semver.valid(version) ? [{ name, version }] : [];
    })
    .sort((a, b) => semver.compare(a.version, b.version))
    .map(({ name }) => name);
