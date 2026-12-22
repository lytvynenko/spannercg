import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';

// `--mode test` keeps databases in memory, so test runs leave nothing behind.
export default defineConfig(({ mode }) => ({
  plugins: [cloudflare({ persistState: mode !== 'test' })],
}));
