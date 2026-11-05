// Sub-item 2b: the config loader (STEP-1-PLAN §2.2, §3 Item 2 "2b" load bullets; DESIGN §12; G3, G18, G31).
//
// Seam this file relies on, src/config/load.ts:
//   loadConfig(dir, deps: { users: UserResolver; fleetUid: number; dev: boolean;
//     validateTemplates?: (all: ReadonlyMap<string, TemplateDef>, agentTypes: ReadonlySet<string>) =>
//       { accepted: Map<string, TemplateDef>; errors: { name: string; reason: string }[] } }): FleetConfig
//   Synchronous. Never throws for a bad, missing or unreadable file: each becomes a ConfigError in
//   `errors` and the other files still load. It reads files with schemas.ts's FILE_KINDS/parseFile.
//   validateTemplates is 4a's whole-set validator (src/templates/validate.ts); every test here
//   passes a stub (helpers/config-tree.ts acceptAllTemplates) unless it tests the seam itself.
//
// Pinned rules (the plan is silent; these are the defaults 2b builds on):
// - ConfigError.file is the path relative to the config dir, '/'-separated ('agents/judge.json').
// - Kinds: a JSON syntax error is 'parse' (parseFile's "invalid JSON:" case), a schema failure
//   'schema', a file that cannot be read 'io'.
// - Only `*.json` files whose name does not start with '.' are read from accounts/, agents/,
//   templates/ and projects/**; only `*.md` from skills/. Anything else there (editor backups,
//   `.swp`, `accounts/<name>.token`, `accounts/<name>.github`, notes) is ignored without an error.
// - A file stem must match /^[A-Za-z0-9._-]+$/ (the esa-profiles key rule): otherwise one 'schema'
//   error and the entity is absent; such a file is not parsed (so it yields no second error).
// - An agent type's or template's `name` must equal its file stem: otherwise a 'schema' error and
//   the entity is absent. An account's `name` is its file stem; a project's `key` its path.
// - projects/: a project file is exactly three levels deep, projects/<source>/<org>/<repo>.json;
//   a .json at any other depth is a 'schema' error. `<repo>.merge.json` beside it (G18) becomes the
//   project's `merge`; an invalid merge file is a 'schema' error and the project loads without
//   `merge`; a merge file with no project file is a 'ref' error.
// - skills: name (stem) → absolute path of the .md file; contents are not read.
// - Missing policy.json or loops.json → every default, no error. Missing esa-profiles.json → {},
//   no error. Missing endpoints.json → an 'io' error, and `endpoints` is still an object, with no
//   models on either side. An invalid singleton file at load gives its defaults (policy, loops)
//   or the same empty endpoints, plus the error.
// - A missing accounts/, agents/, templates/, projects/ or skills/ dir means none, without an error.
// - At load a bad file's entity is simply absent; keeping the last good version is the watcher's
//   job (watch.test.ts).
// - validateTemplates is called exactly once per load, after agent types and templates are loaded:
//   `all` holds every template that passed the shape checks (schema, name = stem), name → def;
//   `agentTypes` the names of the agent types in the snapshot. 2b checks no `by` itself (4a's).
//   `cfg.templates` is its `accepted`; each of its `errors` is a 'schema' ConfigError on
//   templates/<name>.json whose message contains `reason`, and that template is absent.
// - router.key, tokens/** and accounts/<name>.{token,github} are never read: their contents appear
//   nowhere in the snapshot (G28, §2b, §12).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../../src/config/load.ts';
import type { ConfigError, FleetConfig } from '../../src/config/types.ts';
import { tmpDir } from '../helpers/tmp.ts';
import {
  BASIC_CONFIG, OWNER_UID, basicJson, copyBasic, loadDeps, stringsIn, writeConfigTree,
} from '../helpers/config-tree.ts';

const isRoot = process.getuid?.() === 0;

function load(dir: string, over: Parameters<typeof loadDeps>[0] = {}): FleetConfig {
  return loadConfig(dir, loadDeps(over));
}

function errorsFor(cfg: FleetConfig, file: string): ConfigError[] {
  return cfg.errors.filter((e) => e.file === file);
}

function oneError(cfg: FleetConfig, file: string, kind: ConfigError['kind']): ConfigError {
  const errs = errorsFor(cfg, file);
  assert.equal(errs.length, 1, `expected one error for ${file}, got ${JSON.stringify(cfg.errors)}`);
  assert.equal(errs[0]!.kind, kind, JSON.stringify(errs[0]));
  assert.ok(errs[0]!.message.length > 0);
  return errs[0]!;
}

describe('loadConfig: the basic tree', () => {
  const cfg = load(BASIC_CONFIG);

  it('loads with no errors', () => {
    assert.deepEqual(cfg.errors, []);
  });

  it('reads accounts/*.json, naming each account by its file stem', () => {
    assert.deepEqual([...cfg.accounts.keys()].sort(), ['owner', 'second']);
    const owner = cfg.accounts.get('owner')!;
    assert.equal(owner.name, 'owner');
    assert.deepEqual(owner.names, ['Andrew', 'Andy']);
    assert.equal(owner.engineer, true);
    assert.equal(owner.uid, OWNER_UID);
    const second = cfg.accounts.get('second')!;
    assert.equal(second.name, 'second');
    assert.equal(second.wait_class, 'urgent');
    assert.equal(second.uid, undefined);
  });

  it('reads agents/*.json with the backend derived', () => {
    assert.deepEqual([...cfg.agents.keys()].sort(),
      ['fable', 'fact-gatherer', 'fixer', 'haiku', 'implementer', 'judge', 'reviewer', 'test-writer']);
    assert.equal(cfg.agents.get('judge')!.backend, 'claude');
    assert.equal(cfg.agents.get('fixer')!.backend, 'esa');
    assert.deepEqual(cfg.agents.get('reviewer')!.bash_prefixes, ['npm test', 'node --test']);
  });

  it('reads templates/*.json', () => {
    assert.deepEqual([...cfg.templates.keys()].sort(), ['checked', 'linear', 'qa-like', 'software-like', 'spec-like']);
    assert.equal(cfg.templates.get('linear')!.nodes.length, basicJson('templates/linear.json').nodes.length);
  });

  it('reads projects/<source>/<org>/<repo>.json three levels deep, keyed by that path, with its merge file (G18)', () => {
    assert.deepEqual([...cfg.projects.keys()], ['local/afward/scratch']);
    const p = cfg.projects.get('local/afward/scratch')!;
    assert.equal(p.key, 'local/afward/scratch');
    assert.equal(p.account, 'owner');
    assert.equal(p.checkout, '/home/owner/src/scratch');
    assert.deepEqual(p.merge, basicJson('projects/local/afward/scratch.merge.json'));
  });

  it('reads the singleton files', () => {
    assert.deepEqual(cfg.endpoints, basicJson('endpoints.json'));
    assert.deepEqual(cfg.loops, basicJson('loops.json'));
    assert.deepEqual(cfg.policy, {
      evidence_grace_days: 7, max_cards: 20, ...(basicJson('policy.json') as object),
      // item 4's keys (4f), absent from the fixture, at their defaults
      anthropic_levers: { slow: 0.8, steer: 0.9, cap: 1.0 }, anthropic_max_turns: 100, stop_turn_grace_ms: 30_000, handoff_deadline_ms: 120_000,
      haiku: { input_tokens: 8000, digest_quiet_ms: 5000, digest_max_wait_ms: 60_000 },   // 3j's keys at their defaults
    });
    assert.deepEqual(cfg.esaProfiles, basicJson('esa-profiles.json'));
  });

  it('reads skills/*.md as names only: name → absolute path', () => {
    assert.deepEqual([...cfg.skills.entries()], [['review', join(BASIC_CONFIG, 'skills', 'review.md')]]);
    assert.ok(!stringsIn(cfg).some((s) => s.includes('Cite every finding')), 'skill text must not be read');
  });
});

describe('loadConfig: a bad file is one error and the rest still load (G3)', () => {
  it('a JSON syntax error → one parse error naming the file; the entity is absent', () => {
    const dir = copyBasic(tmpDir(), { agents: { haiku: '{ "name": "haiku", ' } });
    const cfg = load(dir);
    oneError(cfg, 'agents/haiku.json', 'parse');
    assert.equal(cfg.errors.length, 1);
    assert.equal(cfg.agents.has('haiku'), false);
    assert.equal(cfg.agents.size, 7);
    assert.equal(cfg.templates.size, 5);
  });

  it('a schema error → one schema error naming the file; the entity is absent', () => {
    const dir = copyBasic(tmpDir(), { agents: { haiku: { ...basicJson('agents/haiku.json'), colour: 'blue' } } });
    const cfg = load(dir);
    oneError(cfg, 'agents/haiku.json', 'schema');
    assert.equal(cfg.errors.length, 1);
    assert.equal(cfg.agents.has('haiku'), false);
    assert.equal(cfg.agents.size, 7);
  });

  it('an account schema error leaves the other account loaded', () => {
    const { names: _drop, ...noNames } = basicJson('accounts/second.json');
    const dir = copyBasic(tmpDir(), { accounts: { second: noNames } });
    const cfg = load(dir);
    oneError(cfg, 'accounts/second.json', 'schema');
    assert.deepEqual([...cfg.accounts.keys()], ['owner']);
  });

  it('an unreadable file → one io error naming the file; the entity is absent', { skip: isRoot && 'root reads mode 000 files' }, () => {
    const dir = copyBasic(tmpDir());
    chmodSync(join(dir, 'agents', 'haiku.json'), 0o000);
    const cfg = load(dir);
    oneError(cfg, 'agents/haiku.json', 'io');
    assert.equal(cfg.errors.length, 1);
    assert.equal(cfg.agents.has('haiku'), false);
    assert.equal(cfg.agents.size, 7);
  });

  it('several bad files → one error each', () => {
    const dir = copyBasic(tmpDir(), {
      agents: { haiku: 'nope' },
      accounts: { second: { wait_class: 'whenever' } },
      templates: { 'qa-like': { name: 'qa-like' } },
    });
    const cfg = load(dir);
    oneError(cfg, 'agents/haiku.json', 'parse');
    oneError(cfg, 'accounts/second.json', 'schema');
    oneError(cfg, 'templates/qa-like.json', 'schema');
    assert.equal(cfg.errors.length, 3);
    assert.equal(cfg.agents.size, 7);
    assert.equal(cfg.accounts.size, 1);
    assert.equal(cfg.templates.size, 4);
  });

  it('a file stem that is not a valid name is an error and the entity is absent', () => {
    const dir = copyBasic(tmpDir(), {
      accounts: { 'bad name': { ...basicJson('accounts/second.json'), names: ['Zed'] } },
      agents: { 'a$b': { ...basicJson('agents/haiku.json'), name: 'a$b' } },
    });
    const cfg = load(dir);
    oneError(cfg, 'accounts/bad name.json', 'schema');
    oneError(cfg, 'agents/a$b.json', 'schema');
    assert.equal(cfg.accounts.has('bad name'), false);
    assert.equal(cfg.agents.has('a$b'), false);
    assert.equal(cfg.accounts.size, 2);
    assert.equal(cfg.agents.size, 8);
  });

  it("an agent type's name must equal its file stem", () => {
    const dir = copyBasic(tmpDir(), { agents: { helper: basicJson('agents/haiku.json') } });   // name: haiku
    const cfg = load(dir);
    oneError(cfg, 'agents/helper.json', 'schema');
    assert.equal(cfg.agents.has('helper'), false);
    assert.equal(cfg.agents.get('haiku')!.name, 'haiku');   // the real haiku.json is untouched
  });

  it("a template's name must equal its file stem", () => {
    const dir = copyBasic(tmpDir(), { templates: { straight: basicJson('templates/linear.json') } });
    const cfg = load(dir);
    oneError(cfg, 'templates/straight.json', 'schema');
    assert.equal(cfg.templates.has('straight'), false);
    assert.ok(cfg.templates.has('linear'));
  });

  it('files that are not config files are ignored without an error', () => {
    const haiku = JSON.stringify(basicJson('agents/haiku.json'));
    const dir = copyBasic(tmpDir(), {
      files: {
        'agents/notes.txt': 'not config',
        'agents/.haiku.json.swp': 'binary junk',
        'agents/haiku.json~': haiku,
        'agents/.hidden.json': '{',
        'templates/README.md': '# templates',
        'accounts/owner.token': 'tok',
        'skills/notes.txt': 'not a skill',
      },
    });
    const cfg = load(dir);
    assert.deepEqual(cfg.errors, []);
    assert.equal(cfg.agents.size, 8);
    assert.deepEqual([...cfg.skills.keys()], ['review']);
  });
});

describe('loadConfig: singleton files', () => {
  it('missing policy.json and loops.json → every default, no error', () => {
    const dir = copyBasic(tmpDir());
    rmSync(join(dir, 'policy.json'));
    rmSync(join(dir, 'loops.json'));
    const cfg = load(dir);
    assert.deepEqual(cfg.errors, []);
    assert.equal(cfg.policy.defaults.max_attempts, 2);
    assert.deepEqual(cfg.policy.defaults.rounds, { test: 3, review: 3, qa: 2 });
    assert.equal(cfg.policy.citation_header_words, 40);
    assert.equal(cfg.loops.error_streak, 4);
    assert.equal(cfg.loops.ngram.min_output_tokens, 16000);
  });

  it('an invalid policy.json at load → its error and the defaults', () => {
    const dir = copyBasic(tmpDir(), { policy: { ...basicJson('policy.json'), poll_interval_ms: 1, typo: 1 } });
    const cfg = load(dir);
    oneError(cfg, 'policy.json', 'schema');
    assert.equal(cfg.policy.poll_interval_ms, 5000);
    assert.equal(cfg.policy.defaults.max_attempts, 2);
  });

  it('missing endpoints.json → an io error, and endpoints with no models', () => {
    const dir = copyBasic(tmpDir());
    rmSync(join(dir, 'endpoints.json'));
    const cfg = load(dir);
    oneError(cfg, 'endpoints.json', 'io');
    assert.deepEqual(cfg.endpoints['llama-router'].models, {});
    assert.deepEqual(cfg.endpoints.anthropic.models, {});
    assert.equal(cfg.agents.size, 8, 'a model missing from endpoints is not a load error (7b reports it)');
  });

  it('an invalid endpoints.json → its error, and endpoints with no models', () => {
    const dir = copyBasic(tmpDir(), { endpoints: '{"llama-router": ' });
    const cfg = load(dir);
    oneError(cfg, 'endpoints.json', 'parse');
    assert.deepEqual(cfg.endpoints['llama-router'].models, {});
    assert.deepEqual(cfg.endpoints.anthropic.models, {});
  });

  it('missing esa-profiles.json → no profiles (its absence alone is not an error)', () => {
    const dir = copyBasic(tmpDir());
    rmSync(join(dir, 'esa-profiles.json'));
    const cfg = load(dir);
    assert.deepEqual(cfg.esaProfiles, {});
    assert.deepEqual(errorsFor(cfg, 'esa-profiles.json'), []);
    // the local types now name missing profiles: refs.test.ts covers those errors
    assert.equal(cfg.agents.has('judge'), true);
  });
});

describe('loadConfig: projects and merge files (G18)', () => {
  it('reads several projects under different sources and orgs', () => {
    const dir = copyBasic(tmpDir(), {
      projects: {
        'GitHub/ioctlLR/composer-meter': { account: 'second', forge_remote: 'git@github.com:ioctlLR/composer-meter.git' },
        'local/afward/BookmarkableXmlReader': { account: 'owner' },
      },
    });
    const cfg = load(dir);
    assert.deepEqual(cfg.errors, []);
    assert.deepEqual([...cfg.projects.keys()].sort(),
      ['GitHub/ioctlLR/composer-meter', 'local/afward/BookmarkableXmlReader', 'local/afward/scratch']);
    const cm = cfg.projects.get('GitHub/ioctlLR/composer-meter')!;
    assert.equal(cm.key, 'GitHub/ioctlLR/composer-meter');
    assert.equal(cm.account, 'second');
    assert.equal(cm.merge, undefined);
  });

  it('a project file at another depth is an error', () => {
    const dir = copyBasic(tmpDir(), {
      files: {
        'projects/local/shallow.json': { account: 'owner' },
        'projects/local/a/b/deep.json': { account: 'owner' },
      },
    });
    const cfg = load(dir);
    oneError(cfg, 'projects/local/shallow.json', 'schema');
    oneError(cfg, 'projects/local/a/b/deep.json', 'schema');
    assert.deepEqual([...cfg.projects.keys()], ['local/afward/scratch']);
  });

  it('an invalid merge file is an error and the project loads without merge', () => {
    const { approval: _drop, ...noApproval } = basicJson('projects/local/afward/scratch.merge.json');
    const dir = copyBasic(tmpDir(), { merge: { 'local/afward/scratch': noApproval } });
    const cfg = load(dir);
    oneError(cfg, 'projects/local/afward/scratch.merge.json', 'schema');
    const p = cfg.projects.get('local/afward/scratch')!;
    assert.equal(p.account, 'owner');
    assert.equal(p.merge, undefined);
  });

  it('a merge file with no project file is a ref error', () => {
    const dir = copyBasic(tmpDir(), { merge: { 'local/afward/ghost': basicJson('projects/local/afward/scratch.merge.json') } });
    const cfg = load(dir);
    oneError(cfg, 'projects/local/afward/ghost.merge.json', 'ref');
    assert.deepEqual([...cfg.projects.keys()], ['local/afward/scratch']);
  });

  it('an empty projects/ dir and no projects/ dir both mean no projects', () => {
    const a = copyBasic(tmpDir());
    rmSync(join(a, 'projects'), { recursive: true });
    assert.equal(load(a).projects.size, 0);
    assert.deepEqual(load(a).errors, []);
    mkdirSync(join(a, 'projects'));
    assert.equal(load(a).projects.size, 0);
    assert.deepEqual(load(a).errors, []);
  });
});

describe('loadConfig: validateTemplates (4a) is injected', () => {
  it('is called once with every template and the loaded agent type names; accepted becomes cfg.templates', () => {
    const calls: [string[], string[]][] = [];
    const cfg = load(BASIC_CONFIG, {
      validateTemplates: (all, agentTypes) => {
        calls.push([[...all.keys()].sort(), [...agentTypes].sort()]);
        return { accepted: new Map(all), errors: [] };
      },
    });
    assert.deepEqual(cfg.errors, []);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]![0], ['checked', 'linear', 'qa-like', 'software-like', 'spec-like']);
    assert.deepEqual(calls[0]![1], [...cfg.agents.keys()].sort());
    assert.equal(calls[0]![1].length, 8);
  });

  it('agentTypes leaves out a type that failed to load', () => {
    let seen: string[] = [];
    const dir = copyBasic(tmpDir(), { agents: { haiku: '{' } });
    load(dir, { validateTemplates: (all, agentTypes) => { seen = [...agentTypes]; return { accepted: new Map(all), errors: [] }; } });
    assert.equal(seen.includes('haiku'), false);
    assert.equal(seen.length, 7);
  });

  it("2b does not check by: a template naming a missing type reaches validateTemplates and the accept-all stub keeps it", () => {
    const linear = basicJson('templates/linear.json');
    linear.nodes[1].by = 'ghost-writer';
    let got: string[] = [];
    const dir = copyBasic(tmpDir(), { templates: { linear } });
    const cfg = load(dir, { validateTemplates: (all) => { got = [...all.keys()]; return { accepted: new Map(all), errors: [] }; } });
    assert.ok(got.includes('linear'));
    assert.deepEqual(cfg.errors, []);
    assert.equal(cfg.templates.get('linear')!.nodes[1]!.by, 'ghost-writer');
  });

  it('all leaves out a template that failed its shape checks', () => {
    let got: string[] = [];
    const dir = copyBasic(tmpDir(), { templates: { 'qa-like': '{', straight: basicJson('templates/linear.json') } });
    load(dir, { validateTemplates: (all) => { got = [...all.keys()].sort(); return { accepted: new Map(all), errors: [] }; } });
    assert.deepEqual(got, ['checked', 'linear', 'software-like', 'spec-like']);
  });

  it('a template it rejects is absent, with its reason as a schema error', () => {
    const reason = 'send_back target "draft" is not earlier than the check';
    const cfg = load(BASIC_CONFIG, {
      validateTemplates: (all) => {
        const accepted = new Map(all);
        accepted.delete('checked');
        return { accepted, errors: [{ name: 'checked', reason }] };
      },
    });
    const err = oneError(cfg, 'templates/checked.json', 'schema');
    assert.ok(err.message.includes(reason), err.message);
    assert.equal(cfg.errors.length, 1);
    assert.equal(cfg.templates.has('checked'), false);
    assert.deepEqual([...cfg.templates.keys()].sort(), ['linear', 'qa-like', 'software-like', 'spec-like']);
  });
});

describe('loadConfig: secrets are never read (G28, §2b, §12)', () => {
  const SECRETS = {
    'router.key': 'rk-SECRET-router-0123456789',
    'tokens/owner.token': 'sk-ant-oat01-SECRET-owner',
    'tokens/second.token': 'sk-ant-oat01-SECRET-second',
    'accounts/owner.token': 'sk-ant-oat01-SECRET-beside-owner',
    'accounts/owner.github': 'github_pat_SECRET_owner',
  };

  it('router.key, tokens/ and accounts/<name>.{token,github} contents appear nowhere in the snapshot', () => {
    const dir = copyBasic(tmpDir(), { files: SECRETS });
    const cfg = load(dir);
    assert.deepEqual(cfg.errors, []);
    const all = stringsIn(cfg);
    for (const secret of Object.values(SECRETS)) {
      assert.ok(!all.some((s) => s.includes(secret)), `secret ${secret} entered the snapshot`);
      assert.ok(!all.some((s) => s.includes(secret.slice(0, 12))), `part of ${secret} entered the snapshot`);
    }
  });

  it('they are not opened: mode 000 secrets cause no io error', { skip: isRoot && 'root reads mode 000 files' }, () => {
    const dir = copyBasic(tmpDir(), { files: SECRETS });
    for (const rel of Object.keys(SECRETS)) chmodSync(join(dir, rel), 0o000);
    const cfg = load(dir);
    assert.deepEqual(cfg.errors, []);
    assert.equal(cfg.accounts.size, 2);
  });
});

describe('loadConfig: an empty dir', () => {
  it('a dir with only endpoints.json loads empty maps and defaults', () => {
    const dir = writeConfigTree(tmpDir(), { endpoints: basicJson('endpoints.json') });
    const cfg = load(dir);
    assert.deepEqual(cfg.errors, []);
    assert.equal(cfg.accounts.size, 0);
    assert.equal(cfg.agents.size, 0);
    assert.equal(cfg.templates.size, 0);
    assert.equal(cfg.projects.size, 0);
    assert.equal(cfg.skills.size, 0);
    assert.deepEqual(cfg.esaProfiles, {});
    assert.equal(cfg.policy.poll_interval_ms, 5000);
  });
});
