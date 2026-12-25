import * as fs from 'node:fs';
import * as fsAsync from 'node:fs/promises';
import * as path from 'node:path';
import { join } from 'node:path';
import {
  FileSystemError,
  formatError,
  HttpError,
  PlatformError,
  UpdateError,
} from '@ogi-sdk/errors';
import axios, { type AxiosRequestConfig } from 'axios';
import { Effect } from 'effect';
import { app } from 'electron';
import { hostConnection } from '@/electron/host.js';
import { getEffectiveOnlineState } from '@/electron/lib/online.js';
import { setQuitHold } from '@/electron/lib/quit-hold.js';
import { __dirname } from '@/electron/manager/manager.paths.js';
import { ipcProcedure, procedure, router } from '@/electron/rpc/router-core.js';
import { runEffectBoundary as runBoundary } from '@/electron/runtime.js';
import {
  getUpdateChannel,
  relaunchThroughSetup,
  setUpdateChannel,
} from '@/electron/updater.js';
import type {
  OperatingSystem,
  ReleaseUpdateChannel,
} from '@/lib/electron-rpc.js';
import { ElectronRpc } from '@/lib/electron-rpc.js';
import { getCurrentUsername } from '@/lib/platform.js';
import { addToDesktop } from './helpers.app/desktop-shortcut.js';

const axiosRequest = (
  options: AxiosRequestConfig
): Effect.Effect<
  { data: unknown; status: number; success: boolean },
  HttpError
> =>
  Effect.tryPromise({
    try: async () => {
      if (
        options.data &&
        options.headers &&
        (options.headers['Content-Type'] === 'multipart/form-data' ||
          options.headers['Content-Type'] ===
            'application/x-www-form-urlencoded')
      ) {
        const formData = new FormData();
        for (const [key, value] of Object.entries(options.data))
          formData.append(key, value as string);
        options = { ...options, data: formData };
      }
      const response = await axios(options);
      return {
        data: response.data,
        status: response.status,
        success: response.status >= 200 && response.status < 300,
      };
    },
    catch: (cause: unknown) =>
      new HttpError({
        message: axios.isAxiosError(cause) ? cause.message : formatError(cause),
        statusCode: axios.isAxiosError(cause)
          ? (cause.response?.status ?? 500)
          : 500,
        url: options.url,
      }),
  });

const updateChannelEffect = <A>(
  operation: () => A
): Effect.Effect<A, UpdateError> =>
  Effect.try({
    try: operation,
    catch: (cause) => new UpdateError({ message: formatError(cause), cause }),
  });

export default function handler(mainWindow: Electron.BrowserWindow | null) {
  return router(
    procedure(ElectronRpc.app.close, () => {
      setQuitHold(false);
      mainWindow?.close();
    }),
    procedure(ElectronRpc.app.hideWindow, () => mainWindow?.hide()),
    procedure(ElectronRpc.app.showWindow, () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.show();
        mainWindow.focus();
      }
    }),
    procedure(ElectronRpc.app.minimize, () => mainWindow?.minimize()),
    procedure(ElectronRpc.app.quit, () => {
      setQuitHold(false);
      app.quit();
    }),
    procedure(ElectronRpc.app.setQuitHold, (active: boolean) =>
      setQuitHold(active)
    ),
    procedure(ElectronRpc.app.getOS, (): OperatingSystem => {
      if (
        process.platform === 'darwin' ||
        process.platform === 'linux' ||
        process.platform === 'win32'
      ) {
        return process.platform;
      }
      throw new Error(`Unsupported Electron platform '${process.platform}'`);
    }),
    procedure(ElectronRpc.app.grantRootPassword, (_password: string) => {
      throw new Error('Root password grants are not implemented');
    }),
    procedure(
      ElectronRpc.app.openSteamKeyboard,
      (_options: { x: number; y: number; width: number; height: number }) =>
        false
    ),
    ipcProcedure(ElectronRpc.app.axios, (_, options: AxiosRequestConfig) =>
      runBoundary(
        axiosRequest(options).pipe(
          Effect.catchAll((error) =>
            Effect.succeed({
              data: error.message,
              status: error.statusCode,
              success: false,
            })
          )
        )
      )
    ),
    procedure(ElectronRpc.app.isSteamDeck, () =>
      runBoundary(
        Effect.try({
          try: () =>
            process.platform === 'linux' &&
            getCurrentUsername()?.toLowerCase() === 'deck',
          catch: (cause) =>
            new PlatformError({
              message: formatError(cause),
              platform: process.platform,
            }),
        })
      )
    ),
    procedure(ElectronRpc.app.isOnline, () =>
      runBoundary(Effect.sync(() => getEffectiveOnlineState().effectiveOnline))
    ),
    procedure(ElectronRpc.app.getUpdateChannel, () =>
      runBoundary(updateChannelEffect(getUpdateChannel))
    ),
    procedure(
      ElectronRpc.app.setUpdateChannel,
      (channel: ReleaseUpdateChannel) =>
        runBoundary(updateChannelEffect(() => setUpdateChannel(channel)))
    ),
    procedure(ElectronRpc.app.relaunchSetup, (gui: boolean) =>
      runBoundary(
        updateChannelEffect(() =>
          relaunchThroughSetup(mainWindow, gui ? ['--gui'] : [])
        )
      )
    ),
    procedure(ElectronRpc.app.clientConnection, () =>
      runBoundary(Effect.sync(() => hostConnection() ?? null))
    ),
    procedure(ElectronRpc.app.getLocalImage, (requestPath: string) =>
      runBoundary(
        Effect.gen(function* () {
          if (!fs.existsSync(requestPath)) return null;
          const allowedDirs = [
            join(__dirname, 'addons'),
            join(__dirname, 'public'),
            join(__dirname, 'config'),
          ].map((directory) => path.resolve(directory));
          const realPath = yield* Effect.try({
            try: () => fs.realpathSync(requestPath),
            catch: (cause) =>
              new FileSystemError({
                message: formatError(cause),
                path: requestPath,
                cause,
              }),
          });
          const allowed = allowedDirs.some((directory) => {
            const relative = path.relative(directory, realPath);
            return (
              relative === '' ||
              (!relative.startsWith('..') && !path.isAbsolute(relative))
            );
          });
          if (!allowed)
            return yield* Effect.fail(
              new FileSystemError({
                message: 'Path is outside allowed directories',
                path: realPath,
              })
            );
          const ext = path.extname(realPath).slice(1).toLowerCase();
          const mimeType =
            (
              {
                jpg: 'image/jpeg',
                jpeg: 'image/jpeg',
                png: 'image/png',
                gif: 'image/gif',
                webp: 'image/webp',
                bmp: 'image/bmp',
                svg: 'image/svg+xml',
              } as Record<string, string>
            )[ext] ?? 'image/png';
          const buffer = yield* Effect.tryPromise({
            try: () => fsAsync.readFile(realPath),
            catch: (cause) =>
              new FileSystemError({
                message: formatError(cause),
                path: realPath,
                cause,
              }),
          });
          return `data:${mimeType};base64,${buffer.toString('base64')}`;
        })
      )
    ),
    procedure(ElectronRpc.app.addToDesktop, () => runBoundary(addToDesktop()))
  );
}
