import {
  DownloadsLive,
  EventsLive,
  LibraryLive,
  PipelineConfig,
  PipelineLive,
  PromptsLive,
  SleepLock,
} from '@ogi-sdk/core';
import { Effect, Layer } from 'effect';
import { debridFromSettings, torrentMode } from '../lib/debrid';
import { addonDownloads, addonRuntime } from './addons';
import { directEngines } from './engines';
import { durableHooks, recoverPostHooks } from './games-recovery';
import { nativeLaunch } from './library';
import { protocolServices } from './services';
import { nativeSetup } from './setup';
import { Database, downloadRoots, Settings, storage } from './storage';
import { withTorrents } from './torrents';

/**
 * Keeps Windows awake (ES_CONTINUOUS | ES_SYSTEM_REQUIRED) until stdin
 * closes, which a crashed host does too. Encoded to dodge argument quoting;
 * the flags are an int since PowerShell reads 0x80000001 as a negative Int32.
 */
const WINDOWS_AWAKE = Buffer.from(
  `$k = Add-Type -Name Power -Namespace Ogi -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(int flags);'
[void]$k::SetThreadExecutionState(0x80000001)
[void][Console]::In.ReadToEnd()`,
  'utf16le'
).toString('base64');

const sleepLock = Layer.scoped(
  SleepLock,
  Effect.gen(function* () {
    let lock: Bun.Subprocess | undefined;
    const release = () => {
      lock?.kill();
      lock = undefined;
    };
    yield* Effect.addFinalizer(() => Effect.sync(release));
    return {
      set: (active: boolean) =>
        Effect.try(() => {
          if (!active) return release();
          if (lock) return;
          // A closed pipe releases the inhibitor even when the host crashes.
          if (process.platform === 'linux' && Bun.which('systemd-inhibit')) {
            lock = Bun.spawn(
              [
                'systemd-inhibit',
                '--what=sleep',
                '--who=OpenGameInstaller',
                '--why=Installing games',
                'cat',
              ],
              { stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' }
            );
          } else if (process.platform === 'darwin') {
            lock = Bun.spawn(['caffeinate', '-i', '-w', String(process.pid)]);
          } else if (process.platform === 'win32') {
            lock = Bun.spawn(
              [
                'powershell.exe',
                '-NoProfile',
                '-NonInteractive',
                '-EncodedCommand',
                WINDOWS_AWAKE,
              ],
              { stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' }
            );
          }
        }).pipe(Effect.ignore),
    };
  })
);

/** Every host service, downloading into the profile's download location. */
export const hostServices = (directory: string, roots: readonly string[]) => {
  const base = Layer.mergeAll(
    storage(directory, roots),
    EventsLive,
    PromptsLive,
    DownloadsLive
  );
  // Read per operation, so a changed location (or OOBE) applies to the next
  // download while records under earlier ones stay writable.
  const adapters = Layer.unwrapEffect(
    Effect.gen(function* () {
      const settings = yield* Settings;
      const database = yield* Database;
      const writable = () =>
        Effect.runPromise(
          downloadRoots(directory).pipe(
            Effect.provideService(Database, database)
          )
        );
      return Layer.mergeAll(
        durableHooks(directory).pipe(
          Layer.provideMerge(addonRuntime(directory))
        ),
        withTorrents(
          writable,
          directEngines(writable, () =>
            Effect.runPromise(
              settings.get.pipe(
                Effect.map(
                  ({ bandwidthLimit }) =>
                    Math.max(0, bandwidthLimit) * 1024 * 1024
                ),
                Effect.orElseSucceed(() => 0)
              )
            )
          )
        ),
        debridFromSettings(directory),
        nativeSetup(writable, directory),
        sleepLock,
        Layer.succeed(PipelineConfig, {
          get: settings.get.pipe(
            Effect.map(({ fileDownloadLocation, torrentClient }) => ({
              downloadRoot: fileDownloadLocation,
              torrents: torrentMode(torrentClient),
            })),
            Effect.orDie
          ),
        })
      );
    })
  ).pipe(Layer.provideMerge(LibraryLive.pipe(Layer.provideMerge(base))));
  // One launcher, shared (layers memoize by reference): the addon host
  // waits on it before updating addons.
  const launch = recoverPostHooks(directory).pipe(
    Layer.provideMerge(nativeLaunch(directory))
  );
  // Addon downloads need the pipeline, which needs the addons: wired after.
  return addonDownloads.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        PipelineLive,
        launch,
        protocolServices(directory).pipe(Layer.provide(launch))
      ).pipe(Layer.provideMerge(adapters))
    )
  );
};
