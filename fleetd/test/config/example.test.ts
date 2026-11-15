// Sub-item 7h: config.example/ completed and loaded ALONE through the real loader (STEP-7-PLAN §3 7h; DESIGN §12,
// §12a; G545, G547; 7g's refusals are committed, so a bad example would now show as a ConfigError). Fake only.
//
// Seam: no new module. The files under test are config.example/{endpoints,esa-profiles,loops,policy}.json,
// accounts/second.json, projects/local/afward/scratch.json and scratch.merge.json (the dirs agents/, prompts/,
// skills/, templates/ and accounts/owner.json exist already; test/anthropic/prompts.test.ts P1/P2 owns them and their
// byte-identity with the stack fixture, so nothing here repeats that). The loader is src/config/load.ts, with the
// real validateTemplates and a UserResolver stub mapping `afward` to 1000 (fleetd's own uid is 114, not dev).
//
// Rules pinned here:
// E1  config.example/ with no overlay loads with errors === [] (the loader has no warnings, only errors), and every
//     file it names is present: each of the seven new files exists as a regular file on disk and the loader read it
//     (a key of Loaded.texts); every Loaded.texts key exists on disk [plan 7h "every file the loader reads"].
// E2  Loaded shape: the example has the owner and `second` accounts; every agent type's profile is in esa-profiles
//     (checkAgents would already error on a missing one, so this reads the resolved sets); the scratch project is
//     keyed `local/afward/scratch`, belongs to account `owner`, and carries a merge config (scratch.merge.json is
//     read, G161's example); the `software`, `spec` and `qa` templates load [plan 7h; G161].
// E3  policy.json states DESIGN §12's defaults explicitly in the FILE (the schema would fill them if omitted, so the
//     raw JSON is read): max_attempts 2, rounds 3/3/2, active_ms 45 min, swap_quantum_ms 10 min, yield_min_hold_ms
//     120 s, wait classes urgent 5 min and patient 30 min, citation_header_words 40, token_expiry_warn_days 30
//     [plan 7h; DESIGN §12 `policy.json`].
// E4  endpoints.json names llama-router (backend esa) at http://localhost:11434 and the four §12 characterization
//     models the profiles use (Qwen3.8-27B, Qwen3.8-Flash-Next-Q4, Qwen3.6-35B-A3B, Gemma-4-31B) each with max_total, speed_class and
//     quality_class, the 27B with vision.min_px; anthropic is backend claude, auth oauth-token, no base_url
//     [plan 7h; DESIGN §12 `endpoints.json`].
// E5  accounts/second.json: `names`, wait_class urgent, and in the file neither unix_user, google_sub nor engineer;
//     resolved: uid undefined [DESIGN §12 "the second person has none"; plan 7h]. Control: owner.json does carry
//     unix_user `afward` and engineer, which the resolver maps to 1000, so the absences are the example's choice.
// E6  No secret, owner path or owner name: no file in the tree is a token, github or key file (`*.token`, `*.github`,
//     `router.key`, `*.key`, `.env*`); no file text matches a secret shape (sk-ant-, ghp_/github_pat_, a PEM
//     header, `Bearer `, a long base64-ish value after a key/token/secret name) or a home path other than the
//     `/home/owner/` placeholder (the scratch checkout) or the real owner's name `afward`, except the two places the
//     plan's own layout needs it: accounts/owner.json's `unix_user` and the project path `projects/local/afward/`
//     [plan 7h; G545]. Control: the scanner flags a planted secret, path and name (a scan that cannot fire proves
//     nothing).
//
// Fails today (before 7h): E1 (the loader reads no endpoints/esa-profiles/policy/loops and the agents' `profile`
// refs fail), E2, E3, E4, E5 (no second.json); E6's file-presence is vacuous and its scan passes today, as does its control.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadSnapshot } from '../../src/config/load.ts';
import { validateTemplates } from '../../src/templates/validate.ts';
import { fakeUsers } from '../helpers/config-tree.ts';

const EXAMPLE = path.join(import.meta.dirname, '..', '..', '..', 'config.example');
const FLEET_UID = 114;
const NEW_FILES = [
  'endpoints.json', 'esa-profiles.json', 'loops.json', 'policy.json', 'accounts/second.json',
  'projects/local/afward/scratch.json', 'projects/local/afward/scratch.merge.json',
];

const deps = { users: fakeUsers({ afward: 1000, fleet: FLEET_UID }), fleetUid: FLEET_UID, dev: false, validateTemplates };
const load = () => loadSnapshot(EXAMPLE, deps);
const json = (rel: string): any => JSON.parse(fs.readFileSync(path.join(EXAMPLE, rel), 'utf8'));

function walk(dir: string, rel = ''): string[] {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(dir, path.join(rel, e.name)) : [path.join(rel, e.name)]);
}

const SECRET_SHAPES: [string, RegExp][] = [
  ['anthropic token', /sk-ant-/i], ['github token', /\bgh[pousr]_[A-Za-z0-9]{10,}|github_pat_/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/], ['bearer', /\bBearer\s+\S{8,}/i],
  ['keyed value', /["']?(?:token|secret|api_?key|password)["']?\s*[:=]\s*["'][A-Za-z0-9+\/_-]{24,}["']/i],
];

/** Findings for one file's text (rel = its path under the tree). The owner's name is allowed only where the layout needs it. */
function scan(rel: string, text: string): string[] {
  const out = SECRET_SHAPES.filter(([, re]) => re.test(text)).map(([n]) => n);
  if (/\/home\/(?!owner\/)\w+|\/Users\/|\/root\//.test(text)) out.push('home path');
  const body = rel === 'accounts/owner.json' ? text.replace(/("unix_user"\s*:\s*)"afward"/, '$1"x"') : text;
  if (/afward/i.test(body)) out.push('owner name');
  return out;
}

describe('config.example/ alone (7h)', () => {
  it('E1: loads with no error and every file is present and read', () => {
    const { cfg, texts } = load();
    assert.deepEqual(cfg.errors, []);
    for (const f of NEW_FILES) {
      assert.ok(fs.statSync(path.join(EXAMPLE, f)).isFile(), `${f} missing`);
      assert.ok(texts.has(f), `${f} not read by the loader`);
    }
    // Every file on disk is read (a misnamed polcy.json would otherwise be ignored; 7h review). The reverse holds by
    // construction: the loader records only files it opened.
    // prompts/ are read at launch, not by the loader (their presence is test/anthropic/prompts.test.ts's P1).
    for (const f of walk(EXAMPLE).filter((x) => !x.startsWith('prompts/'))) assert.ok(texts.has(f), `on disk but not read by the loader: ${f}`);
  });

  it('E2: accounts, profiles, the scratch project and its merge config, the three templates', () => {
    const { cfg } = load();
    assert.deepEqual([...cfg.accounts.keys()].sort(), ['owner', 'second']);
    assert.equal(cfg.accounts.get('owner')?.uid, 1000);
    for (const [name, a] of cfg.agents) {
      const p = (a as { profile?: string }).profile;
      if (p !== undefined) assert.ok(p in cfg.esaProfiles, `${name}: profile ${p} not in esa-profiles`);
    }
    const proj = cfg.projects.get('local/afward/scratch');
    assert.ok(proj, 'scratch project not loaded');
    assert.equal(proj.account, 'owner');
    assert.ok(proj.merge, 'scratch.merge.json not applied');
    for (const t of ['software', 'spec', 'qa']) assert.ok(cfg.templates.has(t), `template ${t}`);
    // every shipped template loads (none names a script fleetd has no runner for, refs.ts)
    for (const f of fs.readdirSync(path.join(EXAMPLE, 'templates')).filter((f) => f.endsWith('.json')))
      assert.ok(cfg.templates.has(f.slice(0, -5)), `template ${f}: ${JSON.stringify(cfg.errors)}`);
  });

  it('E3: policy.json states the DESIGN §12 defaults in the file', () => {
    const p = json('policy.json');
    assert.equal(p.defaults?.max_attempts, 2);
    assert.deepEqual(p.defaults?.rounds, { test: 3, review: 3, qa: 2 });
    assert.equal(p.defaults?.active_ms, 45 * 60_000);
    assert.equal(p.swap_quantum_ms, 10 * 60_000);
    assert.equal(p.yield_min_hold_ms, 120_000);
    assert.equal(p.wait_classes?.urgent?.max_wait_ms, 5 * 60_000);
    assert.equal(p.wait_classes?.patient?.max_wait_ms, 30 * 60_000);
    assert.equal(p.citation_header_words, 40);
    assert.equal(p.token_expiry_warn_days, 30);
    const { cfg } = load(); // and the loader reads those same values
    assert.equal(cfg.policy.citation_header_words, 40);
    assert.equal(cfg.policy.swap_quantum_ms, 600_000);
  });

  it('E4: endpoints.json names llama-router and the characterization models', () => {
    const e = json('endpoints.json');
    assert.equal(e['llama-router']?.backend, 'esa');
    assert.equal(e['llama-router']?.base_url, 'http://localhost:11434');
    const m = e['llama-router']?.models ?? {};
    for (const id of ['Qwen3.8-27B', 'Qwen3.8-Flash-Next-Q4', 'Qwen3.6-35B-A3B', 'Gemma-4-31B']) {
      assert.equal(typeof m[id]?.max_total, 'number', `${id} max_total`);
      assert.equal(typeof m[id]?.speed_class, 'string', `${id} speed_class`);
      assert.equal(typeof m[id]?.quality_class, 'string', `${id} quality_class`);
    }
    assert.equal(typeof m['Qwen3.8-27B']?.vision?.min_px, 'number');
    assert.equal(e.anthropic?.backend, 'claude');
    assert.equal(e.anthropic?.auth, 'oauth-token');
    assert.equal('base_url' in e.anthropic, false);
    for (const p of Object.values<any>(json('esa-profiles.json'))) assert.ok(p.model in m, `profile model ${p.model} not in endpoints`);
  });

  it('E5: the second account has no unix_user, google_sub or engineer', () => {
    const s = json('accounts/second.json');
    assert.ok(Array.isArray(s.names) && s.names.length > 0);
    assert.equal(s.wait_class, 'urgent');
    for (const k of ['unix_user', 'google_sub', 'engineer']) assert.equal(k in s, false, k);
    assert.equal(load().cfg.accounts.get('second')?.uid, undefined);
    const o = json('accounts/owner.json'); // control
    assert.equal(o.unix_user, 'afward');
    assert.equal(o.engineer, true);
  });

  it('E6: no secret file, secret shape, owner path or owner name', () => {
    const files = walk(EXAMPLE);
    for (const f of files) assert.doesNotMatch(path.basename(f), /\.(token|github|key|pem)$|^\.env|^router\.key$/, f);
    for (const f of files) assert.deepEqual(scan(f, fs.readFileSync(path.join(EXAMPLE, f), 'utf8')), [], f);
  });

  it('E6 control: the scanner fires on a planted secret, path and name', () => {
    assert.deepEqual(scan('x.json', '{"a":"sk-ant-oat01-abc"}'), ['anthropic token']);
    assert.deepEqual(scan('x.json', '{"checkout":"/home/andrew/src"}'), ['home path']);
    assert.deepEqual(scan('x.json', '{"unix_user":"afward"}'), ['owner name']);
    assert.deepEqual(scan('accounts/owner.json', '{"unix_user":"afward"}'), []);
    assert.deepEqual(scan('x.json', '{"api_key":"AAAAAAAAAAAAAAAAAAAAAAAAAAAA"}'), ['keyed value']);
  });
});
