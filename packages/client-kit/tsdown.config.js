import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: { index: 'lib/index.ts', local: 'lib/local.ts' },
  splitting: false,
  sourcemap: true,
  clean: true,
  format: ['cjs', 'esm'],
  dts: true,
  outDir: 'build',
  target: false,
});
