import { createHash } from 'node:crypto';
import * as net from 'node:net';
import { extname } from 'node:path';
import { ConfigError, formatError, ValidationError } from '@ogi-sdk/errors';
import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import axios from 'axios';
import { Effect } from 'effect';
import { procedure, router } from '@/electron/rpc/router-core.js';
import { runEffectBoundary as runBoundary } from '@/electron/runtime.js';
import { Database } from '@/electron/services/index.js';
import { ElectronRpc } from '@/lib/electron-rpc.js';

const logger = createLogger(LOGGER_PREFIXES.electron);

const invalid = (message: string, field: string) =>
  Effect.fail(new ValidationError({ message, field }));

const isPrivateHost = (hostname: string): boolean => {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (net.isIPv4(host)) {
    const [a, b] = host.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  if (net.isIPv6(host)) {
    return (
      host === '::' ||
      host === '::1' ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe80') ||
      host.startsWith('::ffff:')
    );
  }
  return false;
};

const IMAGE_TIMEOUT_MS = 15_000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const EXTENSION_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

const mimeTypeFor = (contentType: string | undefined, url: string): string => {
  const declared = contentType?.split(';')[0]?.trim().toLowerCase();
  if (declared?.startsWith('image/')) return declared;
  return (
    EXTENSION_MIME[extname(new URL(url).pathname).toLowerCase()] ?? 'image/jpeg'
  );
};

const toDataUrl = (mimeType: string, bytes: Uint8Array): string =>
  `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`;

/**
 * Returns the image at `url` as a data URL, served from the cache when it has
 * been fetched before. The cache key is derived from the URL so a renderer
 * cannot poison one entry with another resource.
 */
const loadImage = (url: string) =>
  Effect.gen(function* () {
    const parsed = yield* Effect.try({
      try: () => new URL(url),
      catch: () =>
        new ValidationError({ message: 'Invalid image URL', field: 'url' }),
    });
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return yield* invalid('Image URL must be http(s)', 'url');
    }
    if (isPrivateHost(parsed.hostname)) {
      return yield* invalid('Image URL must not target a local host', 'url');
    }
    const key = createHash('sha256').update(parsed.href).digest('hex');
    const database = yield* Database;
    const cached = yield* database.imageCache.get(key);
    if (cached) return toDataUrl(cached.mimeType, cached.bytes);

    const response = yield* Effect.tryPromise({
      try: () =>
        axios.get<ArrayBuffer>(parsed.href, {
          responseType: 'arraybuffer',
          timeout: IMAGE_TIMEOUT_MS,
          maxContentLength: MAX_IMAGE_BYTES,
          maxRedirects: 5,
          // Redirects are followed internally; re-check each hop so a public
          // URL cannot bounce the main process onto a local service.
          beforeRedirect: (options: { hostname?: string }) => {
            if (isPrivateHost(options.hostname ?? '')) {
              throw new Error('Image redirect targets a local host');
            }
          },
        }),
      catch: (cause) =>
        new ConfigError({
          message: `Failed to fetch image: ${formatError(cause)}`,
          key,
        }),
    });
    const bytes = new Uint8Array(Buffer.from(response.data));
    const mimeType = mimeTypeFor(
      response.headers['content-type'] as string | undefined,
      parsed.href
    );

    // A cache write failure costs a re-fetch next time, nothing more.
    yield* database.imageCache
      .put(key, mimeType, bytes)
      .pipe(
        Effect.catchAll((cause) =>
          Effect.sync(() =>
            logger.sync.warn('[state] Could not cache image', cause)
          )
        )
      );
    return toDataUrl(mimeType, bytes);
  });

/** Remote artwork for the renderer, cached in the profile's image cache. */
export default function imageHandler() {
  return router(
    procedure(ElectronRpc.state.loadImage, (url: string) =>
      runBoundary(loadImage(url))
    )
  );
}
