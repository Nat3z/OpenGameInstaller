import { plugin } from 'bun';

/** Preloaded: an unpackaged `electron` whose app is the test's directory. */
plugin({
  name: 'electron',
  setup: (build) => {
    build.module('electron', () => ({
      loader: 'object',
      exports: {
        app: {
          isPackaged: false,
          getAppPath: () => process.env.TEST_APP,
          quit: () => process.exit(0),
        },
      },
    }));
  },
});
