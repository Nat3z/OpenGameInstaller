import { join } from 'node:path';
import {
  DownloadsLive,
  EventsLive,
  LibraryLive,
  PipelineConfig,
  PipelineLive,
  PromptsLive,
  SleepLock,
} from '@ogi-sdk/core';
import { Effect, Layer, Schema } from 'effect';
import { debridFromSettings, torrentMode } from '../lib/debrid';
import { addonRuntime } from './addons';
import { directEngines } from './engines';
import { nativeLaunch } from './library';
import { nativeSetup } from './setup';
import { Settings, storage } from './storage';
import { withTorrents } from './torrents';

// Only the host controls filesystem locations. Provider settings are local
// and never sent to frontends or included in the websocket credentials.
const ProviderSettings = Schema.parseJson(
  Schema.Struct({
    torrentClient: Schema.Literal(
      'disable',
      'qbittorrent',
      'webtorrent',
      'real-debrid',
      'all-debrid',
      'torbox',
      'premiumize'
    ),
    qbitHost: Schema.optional(Schema.String),
    qbitPort: Schema.optional(Schema.String),
    qbitUsername: Schema.optional(Schema.String),
    qbitPassword: Schema.optional(Schema.String),
    debridApiKey: Schema.optional(Schema.String),
    alldebridApiKey: Schema.optional(Schema.String),
    premiumizeApiKey: Schema.optional(Schema.String),
    torboxApiKey: Schema.optional(Schema.String),
  })
);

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

export const hostServices = (
  directory: string,
  games: Parameters<typeof storage>[1]
) => {
  const root = join(directory, 'games');
  const base = Layer.mergeAll(
    storage(directory, games),
    EventsLive,
    PromptsLive,
    DownloadsLive
  );
  const settings = Layer.effectDiscard(
    Effect.gen(function* () {
      const file = Bun.file(join(directory, 'providers.json'));
      if (yield* Effect.promise(() => file.exists())) {
        const values = yield* Schema.decode(ProviderSettings)(
          yield* Effect.tryPromise(() => file.text())
        );
        yield* (yield* Settings).update(values);
      }
    })
  );
  const adapters = Layer.mergeAll(
    addonRuntime(directory),
    withTorrents(root, directEngines(root)),
    debridFromSettings(directory),
    nativeSetup(root),
    sleepLock,
    Layer.effect(
      PipelineConfig,
      Effect.map(Settings, (settings) => ({
        get: settings.get.pipe(
          Effect.map(({ torrentClient }) => ({
            downloadRoot: root,
            torrents: torrentMode(torrentClient),
          })),
          Effect.orDie
        ),
      }))
    )
  ).pipe(
    Layer.provideMerge(
      Layer.merge(LibraryLive, settings).pipe(Layer.provideMerge(base))
    )
  );
  return Layer.merge(PipelineLive, nativeLaunch).pipe(
    Layer.provideMerge(adapters)
  );
};
