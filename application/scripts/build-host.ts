/**
 * Compiles the Bun host into one executable for electron-builder.
 *   bun scripts/build-host.ts [bun-linux-x64 | bun-windows-x64 | bun-darwin-arm64 ...]
 * Native addons loaded by a relative `require` lose their path once bundled,
 * so they are pointed at their absolute path and embedded in the binary.
 * The drizzle migrations are embedded too, at `drizzle/` (see storage.ts).
 * With OGI_HOST_PREBUILT set, an existing binary is kept (CI builds it first).
 */
import { readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BunPlugin } from 'bun';

// Bun names Windows targets `windows`, not Node's `win32`.
const platform = process.platform === 'win32' ? 'windows' : process.platform;
const target = (process.argv[2] ??
  `bun-${platform}-${process.arch}`) as Bun.Build.Target;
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
    // Migrations are embedded as files, not bundled as modules.
    build.onLoad(
      { filter: /[\\/]drizzle[\\/].*\.(sql|json)$/ },
      async (args) => ({
        contents: new Uint8Array(await Bun.file(args.path).arrayBuffer()),
        loader: 'file',
      })
    );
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

// CI builds the host in its own job and hands it to packaging.
const outfile = join(import.meta.dir, '../build/host', exe);
if (process.env.OGI_HOST_PREBUILT && (await Bun.file(outfile).exists())) {
  console.log(`Using prebuilt build/host/${exe}`);
  process.exit(0);
}

const app = join(import.meta.dir, '..');
const migrations = readdirSync(join(app, 'drizzle'), { recursive: true })
  .map(String)
  .filter((file) => /\.(sql|json)$/.test(file))
  .map((file) => join(app, 'drizzle', file));
const result = await Bun.build({
  entrypoints: [join(app, 'src/bun/main.ts'), ...migrations],
  compile: { target, outfile },
  // Embedded under their own path, so the host reads `drizzle/` as a folder.
  root: app,
  naming: { asset: '[dir]/[name].[ext]' },
  minify: true,
  sourcemap: 'linked',
  plugins: [embedNative],
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
// Each embedded migration also gets an empty sourcemap; only main's is real.
for (const file of readdirSync(dirname(outfile)))
  if (file.endsWith('.js.map') && file !== 'main.js.map')
    rmSync(join(dirname(outfile), file));
console.log(`Built build/host/${exe} for ${target}`);
