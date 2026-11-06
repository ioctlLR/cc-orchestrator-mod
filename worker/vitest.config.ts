import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [cloudflareTest({
    wrangler: { configPath: './wrangler.jsonc' },
    miniflare: {
      bindings: {
        BASE: 'https://fleet.test', UPLINK_KEY: 'test-uplink-key', ALLOWED_EMAILS: 'a@example.com, B@Example.com',
        GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'secret',
      },
    },
  })],
});
