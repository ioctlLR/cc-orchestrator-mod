// 3i: the Haiku type chooser (STEP-3-PLAN §3 3i; rules in the header of test/ports/haiku-chooser.test.ts).
// Valid reply = exactly one candidate; one retry on an invalid reply; every failure takes the first candidate.

import fs from 'node:fs';
import path from 'node:path';
import type { haiku, HaikuDeps } from '../anthropic/haiku.ts';
import type { AnthropicMeter } from '../anthropic/usage.ts';
import type { FleetConfig, TemplateDef } from '../config/types.ts';
import type { AccountName } from '../domain.ts';
import type { Store } from '../store/store.ts';
import type { TaskRow } from '../store/tasks.ts';
import { nodeDef } from '../templates/walk.ts';
import { log } from '../util/log.ts';
import type { ChooserPort } from './fleet-ports.ts';

/** G485: one call's bound; haiku() enforces it. */
export const CHOOSER_TIMEOUT_MS = 20_000;

/** Constant, so the system prompt is identical across tasks (cached prefix, G489). */
const PURPOSE = 'Choose which agent type should run the task node described below. Reply with exactly one candidate name, '
  + 'copied as written, and nothing else.';

export class HaikuChooser implements ChooserPort {
  readonly #d: ConstructorParameters<typeof HaikuChooser>[0];

  constructor(d: {
    call: typeof haiku; deps: HaikuDeps; config: () => FleetConfig; store: Store;
    meter: Pick<AnthropicMeter, 'level'>; systemHead: () => string; configDir: string; timeoutMs?: number;
  }) { this.#d = d; }

  async chooseType(candidates: string[], task: TaskRow, o?: { account: AccountName }): Promise<string> {
    const first = candidates[0];
    if (first === undefined) throw new Error(`chooseType (task ${task.id}): no candidates`);
    if (candidates.length === 1) return first;
    try {
      // Synchronously, before any await: a rolled-back root id can be reused by a later pipeline.
      // G521: the account the engine passed, else the pipeline's; no pipeline row (a spawn's transaction rolled back):
      // the row's own inputs.
      const pipeline = this.#d.store.pipelines.get(task.root);
      const account = o?.account ?? pipeline?.account;
      if (account === undefined) return first;
      const d = this.#d;
      const cfg = d.config();
      const inputs = pipeline !== undefined ? nodeDef(pipeline.template_def as TemplateDef, task.node).in ?? [] : task.in_artifacts;
      const user = [
        ...candidates.map((n) => this.#line(n, cfg)),
        `node: ${task.node}`,
        `inputs: ${inputs.join(', ')}`,
      ].join('\n');
      const system = `${d.systemHead()}\n\n${PURPOSE}`;
      for (let i = 0; i < 2; i++) {
        if (d.meter.level(account) >= cfg.policy.anthropic_levers.cap) return first;
        const r = await d.call(d.deps, {
          account, purpose: 'choose', system, user, timeoutMs: d.timeoutMs ?? CHOOSER_TIMEOUT_MS,
        });
        if (!r.ok) return first;
        const text = r.text.trim();
        if (candidates.includes(text)) return text;
      }
    } catch (e) {
      log('warn', 'chooser: fell back to the first candidate', { task: task.id, error: String(e) });
    }
    return first;
  }

  #line(name: string, cfg: FleetConfig): string {
    try {
      const file = cfg.agents.get(name)?.system_prompt_file;
      if (file === undefined) return name;
      const desc = fs.readFileSync(path.resolve(this.#d.configDir, file), 'utf8').split('\n').map((l) => l.trim()).find((l) => l !== '');
      return desc === undefined ? name : `${name}: ${desc}`;
    } catch { return name; }
  }
}
