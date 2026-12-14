/**
 * Compiles the Bun host into one executable for electron-builder.
 *   bun scripts/build-host.ts [bun-linux-x64 | bun-windows-x64 | bun-darwin-arm64 ...]
 * Native addons loaded by a relative `require` lose their path once bundled,
 * so they are pointed at their absolute path and embedded in the binary.
 */
import { dirname, join } from 'node:path';
import type { BunPlugin } from 'bun';

const target = (process.argv[2] ??
  `bun-${process.platform}-${process.arch}`) as Bun.Build.Target;
const exe = target.includes('windows') ? 'ogi-host.exe' : 'ogi-host';

const datachannel = join(
  dirname(require.resolve('node-datachannel/package.json')),
  'build/Release/node_datachannel.node'
);
const embedNative: BunPlugin = {
  name: 'embed-native',
  setup(build) {
    // uTP is always off in the host (see torrents.ts); don't embed it.
    build.onLoad({ filter: /webtorrent[\\/]lib[\\/]utp\.cjs$/ }, () => ({
      contents: 'module.exports = {};',
      loader: 'js',
    }));
    build.onLoad(
      {
        filter: /node-datachannel[\\/]dist[\\/].*node-datachannel\.(mjs|cjs)$/,
      },
      () => ({
        contents: `module.exports = require(${JSON.stringify(datachannel)});`,
        loader: 'js',
      })
    );
  },
};

const result = await Bun.build({
  entrypoints: [join(import.meta.dir, '../src/bun/main.ts')],
  compile: { target, outfile: join(import.meta.dir, '../build/host', exe) },
  minify: true,
  sourcemap: 'linked',
  plugins: [embedNative],
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
console.log(`Built build/host/${exe} for ${target}`);
