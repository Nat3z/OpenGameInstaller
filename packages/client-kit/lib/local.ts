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
 * Where the app writes `client.json`, same rules as the host itself
 * (`application/src/bun/paths.ts`): `OGI_DIRECTORY` wins (`ogi dev` uses
 * `~/.ogi/dev`), then the packaged install's profile: XDG data on Linux,
 * the app's own folder on Windows and macOS. Pass `directory` for an
 * install anywhere else.
 */
export const dataDirectories = (): ReadonlyArray<string> => {
  // Never fall through to the regular library while a dev host starts.
  if (process.env.OGI_DIRECTORY) return [process.env.OGI_DIRECTORY];
  switch (process.platform) {
    case 'win32':
      return [
        join(
          process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
          'Programs',
          'OpenGameInstaller',
          'update'
        ),
      ];
    case 'darwin':
      return ['/Applications/OpenGameInstaller.app/Contents/MacOS'];
    default:
      return [join(homedir(), '.local', 'share', 'OpenGameInstaller')];
  }
};

/** Reads the first `client.json` found. Fails while the app isn't running. */
export const localCredentials = (
  directory?: string
): Effect.Effect<Credentials, Error> =>
  Effect.suspend(() => {
    const dirs = directory ? [directory] : dataDirectories();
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
