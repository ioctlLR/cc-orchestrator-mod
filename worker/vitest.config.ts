import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [cloudflareTest({
    wrangler: { configPath: './wrangler.jsonc' },
    miniflare: {
      bindings: {
        BASE: 'https://fleet.test', UPLINK_KEY: 'test-uplink-key', ALLOWED_EMAILS: 'a@example.com, B@Example.com',
        GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'secret',
        SESSION_KEY: 'test-session-key', WATCHDOG_KEY: 'test-watchdog-key', OWNER_GOOGLE_SUB: 'owner-sub',
        // Test-only key, generated for this suite.
        VAPID_PRIVATE_KEY: '{"kty":"EC","crv":"P-256","x":"Pgp7--G289VLDeZsCpb-KwAqDWl8YyqFk1M1QboJcYQ","y":"VMby3XKk6AYDGYoLFT_UKiVeEE8kJD_kvMW1xNfXoGo","d":"_MdacJhyD3p4aV9szA5TsC-uN1p3SCbCBUwgADPu_Y8"}',
      },
    },
  })],
});
