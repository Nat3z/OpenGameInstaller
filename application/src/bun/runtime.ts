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
import { addonRuntime } from './addons';
import { directEngines } from './engines';
import { nativeLaunch } from './library';
import { protocolServices } from './services';
import { nativeSetup } from './setup';
import { Settings, storage } from './storage';
import { withTorrents } from './torrents';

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
  // Read once at startup, like the desktop app's download manager.
  const adapters = Layer.unwrapEffect(
    Effect.gen(function* () {
      const settings = yield* Settings;
      const root = (yield* settings.get).fileDownloadLocation;
      return Layer.mergeAll(
        addonRuntime(directory),
        withTorrents(root, directEngines(root)),
        debridFromSettings(directory),
        nativeSetup(root, directory),
        sleepLock,
        Layer.succeed(PipelineConfig, {
          get: settings.get.pipe(
            Effect.map(({ torrentClient }) => ({
              downloadRoot: root,
              torrents: torrentMode(torrentClient),
            })),
            Effect.orDie
          ),
        })
      );
    })
  ).pipe(Layer.provideMerge(LibraryLive.pipe(Layer.provideMerge(base))));
  return Layer.mergeAll(
    PipelineLive,
    nativeLaunch(directory),
    protocolServices(directory)
  ).pipe(Layer.provideMerge(adapters));
};
