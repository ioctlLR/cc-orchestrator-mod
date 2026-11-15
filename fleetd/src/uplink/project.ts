// fleet_assign from claude.ai with no project (DESIGN §9 "Starting work away from a terminal", §10): one Haiku choice
// over the account's projects, its recent pipelines and each clone's recently pushed branches. Valid reply = exactly
// one project key; one retry on an invalid one; no clear answer → undefined, and the caller asks the person.
// One project: chosen without a call. The answer also names the commit the pipeline starts from: the head of the
// project's merge target (else main) in fleet's clone, as last received.

import type { haiku, HaikuDeps } from '../anthropic/haiku.ts';
import type { AnthropicMeter } from '../anthropic/usage.ts';
import type { FleetConfig } from '../config/types.ts';
import type { Paths } from '../daemon/paths.ts';
import type { AccountName, ProjectKey } from '../domain.ts';
import { git } from '../git/run.ts';
import { cloneOf } from '../runners/forge.ts';
import type { Store } from '../store/store.ts';
import { log } from '../util/log.ts';

export const PROJECT_TIMEOUT_MS = 20_000;
const INPUT_CHARS = 2_000;

const PURPOSE = 'Choose which project the work request below belongs to. Reply with exactly one project key from the list, '
  + 'copied as written, or the single word none when no project clearly fits. Nothing else.';

export interface ProjectDeps {
  call: typeof haiku; deps: HaikuDeps; config: () => FleetConfig; store: Store; paths: Paths;
  meter: Pick<AnthropicMeter, 'level'>; systemHead: () => string; timeoutMs?: number;
  /** Tests: the clone's recent branches and a ref's head; production reads the clone. */
  branches?: (key: ProjectKey) => Promise<string[]>;
  head?: (key: ProjectKey, ref: string) => Promise<string | undefined>;
}

/** The account's project keys, sorted (status lists them, G101 follow-up 2026-11-15; the connector resolves names among them). */
export function accountProjectKeys(config: FleetConfig, account: AccountName): ProjectKey[] {
  return [...config.projects.values()].filter((p) => p.account === account).map((p) => p.key).sort();
}

/**
 * A short name from a phone (owner, 2026-11-06): the account's one key that is it or ends in /<it>, any case. The key
 * itself, or the name unchanged when nothing matches (the handler then answers for it), or an error naming the matches.
 */
export function resolveProjectName(keys: readonly ProjectKey[], name: string): { key: string } | { error: string } {
  const want = name.toLowerCase().replace(/^\/+|\/+$/g, '');
  if (keys.includes(name as ProjectKey) || want === '') return { key: name };
  const hits = keys.filter((k) => k.toLowerCase() === want || k.toLowerCase().endsWith(`/${want}`));
  if (hits.length > 1) return { error: `${name} matches several projects; name one of: ${hits.join(', ')}` };
  return { key: hits[0] ?? name };
}

export class ProjectInference {
  readonly #d: ProjectDeps;
  constructor(d: ProjectDeps) { this.#d = d; }

  keys(account: AccountName): ProjectKey[] {
    return accountProjectKeys(this.#d.config(), account);
  }

  /** The project for this request, or undefined when there is no clear answer. */
  async infer(account: AccountName, input: unknown): Promise<ProjectKey | undefined> {
    const keys = this.keys(account);
    if (keys.length <= 1) return keys[0];
    const d = this.#d;
    try {
      const cfg = d.config();
      const lines: string[] = ['projects:'];
      for (const k of keys) lines.push(`- ${k}: recent branches ${(await this.#branches(k)).join(', ') || '(none)'}`);
      const recent = d.store.pipelines.open(account).slice(-10)
        .map((p) => `- pipeline ${p.root} (${p.template}) in ${d.store.tasks.get(p.root)?.project ?? 'no project'}`);
      if (recent.length) lines.push('open pipelines:', ...recent);
      const text = typeof input === 'string' ? input : JSON.stringify(input);
      lines.push('request:', (text ?? '').slice(0, INPUT_CHARS));
      const system = `${d.systemHead()}\n\n${PURPOSE}`;
      for (let i = 0; i < 2; i++) {
        if (d.meter.level(account) >= cfg.policy.anthropic_levers.cap) return undefined;
        const r = await d.call(d.deps, { account, purpose: 'choose', system, user: lines.join('\n'), timeoutMs: d.timeoutMs ?? PROJECT_TIMEOUT_MS });
        if (!r.ok) return undefined;
        const reply = r.text.trim();
        if (reply === 'none') return undefined;
        if ((keys as string[]).includes(reply)) return reply as ProjectKey;
      }
    } catch (e) {
      log('warn', 'uplink: project inference failed', { error: String(e) });
    }
    return undefined;
  }

  /** The commit a new pipeline of this project starts from: its merge target's head (else main) in the clone. */
  async base(key: ProjectKey): Promise<{ ref: string; commit: string | undefined }> {
    const ref = this.#d.config().projects.get(key)?.merge?.target ?? 'main';
    try {
      if (this.#d.head) return { ref, commit: await this.#d.head(key, ref) };
      const r = await git(cloneOf(this.#d.paths, key).env, ['rev-parse', '--verify', '-q', `refs/heads/${ref}^{commit}`], { okCodes: [0, 1] });
      const out = r.stdout.trim();
      return { ref, commit: r.code === 0 && out !== '' ? out : undefined };
    } catch { return { ref, commit: undefined }; }
  }

  async #branches(key: ProjectKey): Promise<string[]> {
    if (this.#d.branches) return this.#d.branches(key);
    try {
      const r = await git(cloneOf(this.#d.paths, key).env,
        ['for-each-ref', '--sort=-committerdate', '--count=8', '--format=%(refname:short)', 'refs/heads'], { okCodes: [0] });
      return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    } catch { return []; }
  }
}
