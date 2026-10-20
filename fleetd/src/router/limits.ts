// limits: the per-model parallel limit (DESIGN §5 "Per-model limits", ruled 2026-10-19; STEP-1-PLAN §2.7, G24).
// The rules are pinned in the header of test/router/limits.test.ts.

import type { LocalModelConfig } from '../config/types.ts';

/**
 * endpoints.json `max_parallel` wins whatever the slots; otherwise slots − 1 keeps one slot free. With no
 * override, slots null, 0 or 1 is a config error the band shows (G24: 0 is treated like null).
 */
export function maxParallel(model: string, slots: number | null, cfg?: LocalModelConfig): { value: number } | { error: string } {
  if (cfg?.max_parallel !== undefined) return { value: cfg.max_parallel };
  if (slots !== null && slots >= 2) return { value: slots - 1 };
  const why = slots === null ? 'the router reports no slot count' : `the router reports ${slots} slot${slots === 1 ? '' : 's'}`;
  return { error: `${why}; set max_parallel in endpoints.json for ${model}` };
}
