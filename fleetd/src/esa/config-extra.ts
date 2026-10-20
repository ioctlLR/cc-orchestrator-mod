// fleetd's step-2 overrides to ESA's engine config (STEP-2-PLAN §3 "1a", §2.2; §6 G40, G41;
// DESIGN §2a, §6 Minimal context, §12 esa-profiles.json).
//
// Step 1's overrides (router key, state dir, profiles, pi.extra_extensions, sandbox masked_paths,
// questions.timeout_s) live in src/router/esa-config.ts; buildEsaConfig merges the two before
// loadConfig, so neither set clobbers the other.
//
// What is deliberately NOT set here (G41): defaults.max_sessions (6) and questions.max_questions (2)
// stand at ESA's defaults — the per-type cap is a delegate argument (1b). relay passes through only
// reserve_tokens and handoff_words (the two DESIGN §2a names); handoff_deadline_s and
// summarize_timeout_s stay ESA's.

import type { ConfigOverrides } from 'external-subagents/core';
import type { FleetConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';

export function esaOverrides(cfg: FleetConfig, p: Paths): ConfigOverrides {
  const o: ConfigOverrides = {
    // G40: no AGENTS.md/CLAUDE.md from the worktree; the brief is the only context.
    pi: { context_files: false },
    // G41: fleetd drives handoffs itself; the agent never yields its lease on its own.
    yield: { mode: 'never' },
    // A verdict pending this long counts as parked: the lease is given up until it comes.
    policy: { park_after_ms: 30_000 },
  };
  const relay = cfg.policy.relay;
  if (relay !== undefined) {
    // Only the keys that are set; no `relay` key at all when policy.json has none.
    const r: NonNullable<ConfigOverrides['relay']> = {};
    if (relay.reserve_tokens !== undefined) r.reserve_tokens = relay.reserve_tokens;
    if (relay.handoff_words !== undefined) r.handoff_words = relay.handoff_words;
    o.relay = r;
  }
  return o;
}
