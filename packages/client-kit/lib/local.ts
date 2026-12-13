import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Effect, Schema } from 'effect';
import { OGIClient } from './client';
import type { Credentials } from './ogi-client';
import type { ReconnectOptions } from './reconnect';

/**
 * Bun/Node only (reads the disk), so it lives at `@ogi-sdk/client-kit/local`
 * and the main entry stays browser-safe.
 */

const ClientFile = Schema.parseJson(
  Schema.Struct({ url: Schema.String, token: Schema.String })
);

/**
 * Where the app writes `client.json`, same rules as the app itself:
 * `OGI_DIRECTORY` wins (`ogi dev` uses `~/.ogi/dev`), then the Linux data
 * directory. Windows and macOS builds keep data next to the executable, so
 * pass `directory` there.
 */
export const dataDirectories = (): ReadonlyArray<string> => {
  const dirs: string[] = [];
  // Never fall through to the regular library while a dev host starts.
  if (process.env.OGI_DIRECTORY) return [process.env.OGI_DIRECTORY];
  if (process.platform === 'linux')
    dirs.push(join(homedir(), '.local', 'share', 'OpenGameInstaller'));
  return dirs;
};

/** Reads the first `client.json` found. Fails while the app isn't running. */
export const localCredentials = (
  directory?: string
): Effect.Effect<Credentials, Error> =>
  Effect.suspend(() => {
    const dirs = directory ? [directory] : dataDirectories();
    if (dirs.length === 0) return Effect.fail(new Error('no data directory'));
    return Effect.firstSuccessOf(
      dirs.map((dir) =>
        Effect.tryPromise(() =>
          readFile(join(dir, 'client.json'), 'utf8')
        ).pipe(Effect.flatMap(Schema.decode(ClientFile)))
      )
    );
  }).pipe(
    Effect.mapError(
      () =>
        new Error(
          'No client.json found; is OpenGameInstaller running? Set OGI_DIRECTORY or pass its data directory.'
        )
    )
  );

/** A live client on the locally running app; follows it across restarts. */
export const connectLocal = (
  options: Omit<ReconnectOptions, 'credentials'> & {
    readonly directory?: string;
  } = {}
): OGIClient =>
  OGIClient.live({
    ...options,
    credentials: localCredentials(options.directory),
  });
