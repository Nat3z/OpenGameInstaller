import { exec } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import {
  FileSystemError,
  formatError,
  HttpError,
  PlatformError,
} from '@ogi-sdk/errors';
import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import axios from 'axios';
import { Effect } from 'effect';
import { getBunSetupAction } from './bun-setup.js';

const logger = createLogger(LOGGER_PREFIXES.core);

const run = (
  executable: string
): Effect.Effect<{ stdout: string; stderr: string }, PlatformError> =>
  Effect.async((resume) => {
    const child = exec(executable, (error, stdout, stderr) =>
      resume(
        error
          ? Effect.fail(
              new PlatformError({
                message: error.message,
                platform: process.platform,
              })
            )
          : Effect.succeed({ stdout, stderr })
      )
    );
    return Effect.sync(() => child.kill());
  });

const download = (
  url: string,
  destination: string
): Effect.Effect<void, HttpError | FileSystemError> =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () => axios.get<ArrayBuffer>(url, { responseType: 'arraybuffer' }),
      catch: (cause: unknown) =>
        new HttpError({
          message: axios.isAxiosError(cause)
            ? cause.message
            : formatError(cause),
          statusCode: axios.isAxiosError(cause)
            ? (cause.response?.status ?? 0)
            : 0,
          url,
        }),
    });
    yield* Effect.tryPromise({
      try: () => fs.writeFile(destination, Buffer.from(response.data)),
      catch: (cause) =>
        new FileSystemError({
          message: formatError(cause),
          path: destination,
          cause,
        }),
    });
  });

/**
 * Installs what addons need (git, bun, 7-Zip on Windows). `ok` is false when
 * a tool is still missing; `restartRequired` once a new tool needs the app
 * restarted to be on its PATH.
 */
export const installTools = (
  dataDir: string,
  onLog: (line: string) => void
): Effect.Effect<{ ok: boolean; restartRequired: boolean }> => {
  const log = (content: string): void => {
    onLog(content);
    logger.sync.info(`[tools] ${content}`);
  };
  const command = (
    executable: string
  ): Effect.Effect<{ stdout: string; stderr: string }, PlatformError> =>
    run(executable).pipe(
      Effect.tap(({ stdout, stderr }) =>
        Effect.sync(() => {
          log(stdout);
          log(stderr);
        })
      )
    );
  const commandExists = (executable: string): Effect.Effect<boolean> =>
    command(executable).pipe(
      Effect.as(true),
      Effect.catchAll(() => Effect.succeed(false))
    );
  const runInstaller = (
    installerUrl: string,
    installerPath: string,
    installCommand: string,
    successMessage: string
  ): Effect.Effect<void, HttpError | FileSystemError | PlatformError> =>
    Effect.gen(function* () {
      yield* download(installerUrl, installerPath);
      log(`Downloaded ${installerPath}`);
      yield* command(installCommand);
      yield* Effect.tryPromise({
        try: () => fs.rm(installerPath, { force: true }),
        catch: (cause) =>
          new FileSystemError({
            message: formatError(cause),
            path: installerPath,
            cause,
          }),
      });
      log(successMessage);
    });
  return Effect.gen(function* () {
    // Same check as the desktop startup: NixOS installs Bun itself.
    const nixOS = yield* commandExists('command -v nixos-rebuild');
    let clean = true;
    let restart = false;
    const attempt = <E>(effect: Effect.Effect<void, E>) =>
      effect.pipe(
        Effect.either,
        Effect.tap((result) =>
          Effect.sync(() => {
            if (result._tag === 'Left') {
              clean = false;
              log(`Error: ${formatError(result.left)}`);
            }
          })
        )
      );

    if (
      process.platform === 'win32' &&
      !(yield* commandExists('"C:\\Program Files\\7-Zip\\7z.exe" --help'))
    ) {
      const result = yield* attempt(
        runInstaller(
          'https://7-zip.org/a/7z2407-x64.exe',
          join(dataDir, '7z-install.exe'),
          '7z-install.exe /S /D="C:\\Program Files\\7-Zip"',
          'Successfully installed 7zip.'
        )
      );
      if (result._tag === 'Right') restart = true;
    }

    if (!(yield* commandExists('git --version'))) {
      if (process.platform === 'win32') {
        const installerPath = join(dataDir, 'git-install.exe');
        const result = yield* attempt(
          runInstaller(
            'https://github.com/git-for-windows/git/releases/download/v2.46.0.windows.1/Git-2.46.0-64-bit.exe',
            installerPath,
            `${installerPath} /VERYSILENT /NORESTART /NOCANCEL`,
            'Successfully installed git.'
          )
        );
        if (result._tag === 'Right') restart = true;
      } else {
        const message =
          'Git is not installed, and OpenGameInstaller cannot install it automatically on this platform. Install Git manually, then try again.';
        clean = false;
        log(`Error: ${message}`);
      }
    }

    const bunSetup = getBunSetupAction({
      installed: yield* commandExists('bun --version'),
      isNixOS: nixOS,
      platform: process.platform,
      username: os.userInfo().username,
    });
    if (bunSetup.type === 'install') {
      const install = Effect.forEach(
        bunSetup.commands,
        (executable) => command(executable),
        { discard: true }
      );
      const result = yield* attempt(install);
      if (result._tag === 'Right') restart = true;
    } else if (bunSetup.type === 'upgrade') {
      yield* command('bun upgrade').pipe(Effect.ignore);
    } else if (bunSetup.type === 'unsupported') {
      yield* attempt(
        Effect.fail(
          new PlatformError({
            message: nixOS
              ? 'Bun is not installed. Automatic installation is disabled on NixOS. Install Bun with your system package manager, then try again.'
              : 'Bun is not installed, and OpenGameInstaller cannot install it automatically on this platform. Install Bun manually, then try again.',
            platform: process.platform,
          })
        )
      );
    }
    return { ok: clean, restartRequired: restart };
  });
};
