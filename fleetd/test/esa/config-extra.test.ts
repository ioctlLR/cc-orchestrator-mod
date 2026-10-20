// Sub-item 1a (STEP-2-PLAN §3 "1a", §2.2; §6 G40, G41): fleetd's step-2 overrides to ESA's engine config.
// DESIGN §2a (relay thresholds, the router key, R16), §6 Minimal context, §12 esa-profiles.json.
//
// Already pinned by step 1's 7a (test/router/esa-config.test.ts), not repeated here: router.api_key_cmd
// reading the key file (shell-quoted), ESA_ROUTER_API_KEY deleted at startup (main.ts; daemon lifecycle
// tests), project_config: false, requester 'fleetd', no user config read, masked_paths, timeout_s null.
//
// Seams the implementer provides:
//   src/esa/config-extra.ts
//     export function esaOverrides(cfg: FleetConfig, p: Paths): ConfigOverrides;
//       ConfigOverrides is external-subagents/core's. It returns at least
//         { pi: { context_files: false }, yield: { mode: 'never' }, policy: { park_after_ms: 30_000 } }
//       plus `relay: { reserve_tokens?, handoff_words? }` copied from cfg.policy.relay when that is set
//       (only the keys that are set; no `relay` key at all when cfg.policy.relay is undefined).
//   src/router/esa-config.ts
//     buildEsaConfig(cfg, p) deep-merges esaOverrides(cfg, p) with its own step-1 overrides before
//     loadConfig, so step 1's keys (pi.extra_extensions [] among them) survive next to the new pi key.
//   src/config/types.ts   PolicyConfig gains   relay?: { reserve_tokens?: number; handoff_words?: number };
//   src/config/schemas.ts PolicySchema gains   relay: z.strictObject({ reserve_tokens: posInt.optional(),
//                                                handoff_words: posInt.optional() }).optional()
//
// Rules pinned here that DESIGN.md and the plan leave implicit:
//   - G41: ESA's own defaults stand for defaults.max_sessions (6) and questions.max_questions (2): fleetd
//     overrides neither in the engine config (the per-type cap is a delegate argument, 1b).
//   - relay passes through only reserve_tokens and handoff_words (the two DESIGN §2a names);
//     handoff_deadline_s and summarize_timeout_s stay ESA's.
//   - A bad relay value reaching buildEsaConfig is refused by ESA's own validation (its message), even
//     though in production PolicySchema refuses it first.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DEFAULT_CONFIG } from 'external-subagents/core';
import { esaOverrides } from '../../src/esa/config-extra.ts';
import { buildEsaConfig } from '../../src/router/esa-config.ts';
import { PolicySchema } from '../../src/config/schemas.ts';
import { makeConfig, makePaths, withEnv } from '../router/fixtures.ts';
import { tmpDir } from '../helpers/tmp.ts';

/** A temp HOME (no XDG_CONFIG_HOME, no env key) around fn, so nothing reads the real home. */
function inHome<T>(fn: (home: string) => T): Promise<T> {
  const home = tmpDir('fleetd-1a-');
  return withEnv({ HOME: home, XDG_CONFIG_HOME: undefined, ESA_ROUTER_API_KEY: undefined }, () => fn(home));
}

function layout(home: string) {
  return makePaths(path.join(home, 'state'), path.join(home, 'config'), path.join(home, 'run', 'fleetd.sock'));
}

function withRelay(relay: unknown) {
  const cfg = makeConfig();
  (cfg.policy as any).relay = relay;
  return cfg;
}

describe('esaOverrides', () => {
  it('carries context_files false, yield never and park_after_ms 30000', async () => {
    await inHome((home) => {
      const o = esaOverrides(makeConfig(), layout(home));
      assert.equal(o.pi?.context_files, false);
      assert.equal(o.yield?.mode, 'never');
      assert.equal(o.policy?.park_after_ms, 30_000);
    });
  });

  it('has no relay key when policy.json sets none', async () => {
    await inHome((home) => {
      const cfg = makeConfig();
      assert.equal((cfg.policy as any).relay, undefined, 'fixture: the basic policy.json has no relay');
      assert.equal(esaOverrides(cfg, layout(home)).relay, undefined);
    });
  });
});

describe('buildEsaConfig with the step-2 overrides', () => {
  it('pi.context_files is false (G40: no AGENTS.md/CLAUDE.md from the worktree)', async () => {
    await inHome((home) => {
      assert.equal(DEFAULT_CONFIG.pi.context_files, true, "control: ESA's default loads them");
      assert.equal(buildEsaConfig(makeConfig(), layout(home)).pi.context_files, false);
    });
  });

  it("yield.mode is 'never' (G41)", async () => {
    await inHome((home) => {
      assert.equal(DEFAULT_CONFIG.yield.mode, 'cooperative', "control: ESA's default");
      assert.equal(buildEsaConfig(makeConfig(), layout(home)).yield.mode, 'never');
    });
  });

  it('policy.park_after_ms is 30000', async () => {
    await inHome((home) => {
      assert.equal(buildEsaConfig(makeConfig(), layout(home)).policy.park_after_ms, 30_000);
    });
  });

  it("ESA's defaults stand for max_sessions and max_questions (G41)", async () => {
    await inHome((home) => {
      const esa = buildEsaConfig(makeConfig(), layout(home));
      assert.equal(esa.defaults.max_sessions, DEFAULT_CONFIG.defaults.max_sessions);
      assert.equal(esa.defaults.max_sessions, 6);
      assert.equal(esa.questions.max_questions, DEFAULT_CONFIG.questions.max_questions);
      assert.equal(esa.questions.max_questions, 2);
    });
  });

  it("step 1's keys survive the merge next to the new ones", async () => {
    await inHome((home) => {
      const p = layout(home);
      const esa = buildEsaConfig(makeConfig(), p);
      assert.deepEqual(esa.pi.extra_extensions, [], 'pi.extra_extensions (same pi object as context_files)');
      assert.equal(esa.sandbox.enabled, true);
      assert.equal(esa.questions.timeout_s, null);
      assert.equal(esa.state_dir, p.esaState);
      assert.equal(esa.router.api_key_cmd, `cat '${p.routerKey}'`);
    });
  });

  it("with no relay in policy.json, ESA's relay defaults stand", async () => {
    await inHome((home) => {
      assert.deepEqual(buildEsaConfig(makeConfig(), layout(home)).relay, DEFAULT_CONFIG.relay);
    });
  });

  it('policy.json relay sets reserve_tokens and handoff_words; the rest stays ESA’s', async () => {
    await inHome((home) => {
      const esa = buildEsaConfig(withRelay({ reserve_tokens: 12_000, handoff_words: 800 }), layout(home));
      assert.deepEqual(esa.relay, { ...DEFAULT_CONFIG.relay, reserve_tokens: 12_000, handoff_words: 800 });
      const one = buildEsaConfig(withRelay({ handoff_words: 1_500 }), layout(home));
      assert.deepEqual(one.relay, { ...DEFAULT_CONFIG.relay, handoff_words: 1_500 });
    });
  });

  it("a bad relay value is refused with ESA's validation message", async () => {
    await inHome((home) => {
      assert.throws(
        () => buildEsaConfig(withRelay({ reserve_tokens: 0 }), layout(home)),
        /external-subagents: relay\.reserve_tokens must be a positive integer/,
      );
    });
  });
});

describe('policy.json relay (PolicySchema)', () => {
  it('is optional: absent parses to no relay', () => {
    const r = PolicySchema.safeParse({});
    assert.ok(r.success, JSON.stringify(r.error?.issues));
    assert.equal((r.data as any).relay, undefined);
  });

  it('accepts reserve_tokens and handoff_words, each optional', () => {
    for (const relay of [{ reserve_tokens: 9_000, handoff_words: 700 }, { reserve_tokens: 9_000 }, {}]) {
      const r = PolicySchema.safeParse({ relay });
      assert.ok(r.success, `${JSON.stringify(relay)}: ${JSON.stringify(r.error?.issues)}`);
      assert.deepEqual((r.data as any).relay, relay);
    }
  });

  it('refuses a non-positive value and an unknown relay key', () => {
    for (const relay of [{ reserve_tokens: 0 }, { handoff_words: -1 }, { handoff_words: 1.5 }, { handoff_deadline_s: 60 }]) {
      assert.equal(PolicySchema.safeParse({ relay }).success, false, JSON.stringify(relay));
    }
  });
});
