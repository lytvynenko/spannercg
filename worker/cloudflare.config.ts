import { bindings, defineConfig, exports } from 'cf/config';
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' };

export default defineConfig({
  worker: {
    name: 'spannercg',
    compatibilityDate: '2026-12-17',
    entrypoint,
    observability: { enabled: true },
    env: {
      SPANNERCG_READ_TOKEN: bindings.secret(),
      SPANNERCG_WRITE_TOKEN: bindings.secret(),
    },
    exports: {
      GraphDatabase: exports.durableObject({ storage: 'sqlite' }),
    },
  },
});
