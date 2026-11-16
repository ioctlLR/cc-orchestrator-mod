// Sub-item 2b: cross-references between config files (STEP-1-PLAN §3 Item 2 "2b" refs bullets;
// DESIGN §3 Accounts, §12).
//
// Seam: loadConfig (src/config/load.ts, see load.test.ts) runs the checks of src/config/refs.ts after
// every file has parsed; this file tests them through loadConfig only, so refs.ts's own exports are
// the implementer's to choose.
//
// Pinned rules (the plan is silent; these are the defaults 2b builds on):
// - A ref error is kind 'ref' on the file that holds the dangling reference. An agent type naming
//   a missing profile is absent; a project naming a missing account is absent; the account-wide
//   checks and local_equivalent below keep the entity.
// - Refs resolve against the entities that survived the earlier checks (an account absent for a
//   schema error leaves its projects dangling). Order: agent types, then templates, then projects.
// - `local_equivalent` must name a present type whose backend is 'esa' (a local type); a missing
//   or Anthropic target is a 'ref' error and the naming type loads without the field (ruled
//   2026-10-20; nothing cascades from it).
// - 2b does not check a template's `by`: that is 4a's validateTemplates, which gets the loaded
//   agent type names (`agentTypes`), so a type absent for any reason is missing there.
// - More than one account with `engineer: true` → a 'ref' error whose message names `engineer`;
//   every account still loads.
// - Two accounts sharing a name in `names` → a 'ref' error whose message contains that name;
//   names compare case-insensitively (the chat matches them in plain language, §3 Accounts);
//   every account still loads.
// - A profile's model missing from endpoints.json is not a load error (the monitor reports it, 7b).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../../src/config/load.ts';
import type { ConfigError, FleetConfig, TemplateDef } from '../../src/config/types.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { basicJson, copyBasic, loadDeps, type ConfigTreeSpec } from '../helpers/config-tree.ts';

function loadWith(overlay: ConfigTreeSpec): FleetConfig {
  return loadConfig(copyBasic(tmpDir(), overlay), loadDeps());
}

function refErrors(cfg: FleetConfig, file: string): ConfigError[] {
  return cfg.errors.filter((e) => e.file === file && e.kind === 'ref');
}

function assertOneRef(cfg: FleetConfig, file: string, mentions?: string): void {
  const errs = refErrors(cfg, file);
  assert.equal(errs.length, 1, `expected one ref error for ${file}, got ${JSON.stringify(cfg.errors)}`);
  if (mentions) assert.ok(errs[0]!.message.includes(mentions), `"${errs[0]!.message}" should mention ${mentions}`);
}

const agent = (name: string): any => basicJson(`agents/${name}.json`);
const account = (name: string): any => basicJson(`accounts/${name}.json`);

describe('refs: agent type → ESA profile', () => {
  it("a profile missing from esa-profiles.json is a ref error and the type is absent", () => {
    const profiles = basicJson('esa-profiles.json');
    delete profiles.fix;
    const cfg = loadWith({ esaProfiles: profiles });
    assertOneRef(cfg, 'agents/fixer.json', 'fix');
    assert.equal(cfg.agents.has('fixer'), false);
    assert.ok(cfg.agents.has('implementer'));
  });

  it('a type naming a profile that does not exist is a ref error and the type is absent', () => {
    const cfg = loadWith({ agents: { implementer: { ...agent('implementer'), profile: 'ghost' } } });
    assertOneRef(cfg, 'agents/implementer.json', 'ghost');
    assert.equal(cfg.agents.has('implementer'), false);
  });

  it("an absent type is missing from validateTemplates' agentTypes, which can then reject its templates", () => {
    const reason = (by: string): string => `by "${by}" is not an agent type`;
    const performer = (by: string): boolean => by === 'judge' || by === 'user' || by.startsWith('script:') || by.startsWith('external:');
    let seen: string[] = [];
    const validateTemplates = (all: ReadonlyMap<string, TemplateDef>, agentTypes: ReadonlySet<string>) => {
      seen = [...agentTypes];
      const accepted = new Map<string, TemplateDef>();
      const errors: { name: string; reason: string }[] = [];
      for (const [name, t] of all) {
        const bad = t.nodes.map((n) => n.by).find((by) => by !== undefined && !performer(by) && !agentTypes.has(by));
        if (bad === undefined) accepted.set(name, t);
        else errors.push({ name, reason: reason(bad) });
      }
      return { accepted, errors };
    };
    const dir = copyBasic(tmpDir(), { agents: { implementer: { ...agent('implementer'), profile: 'ghost' } } });
    const cfg = loadConfig(dir, loadDeps({ validateTemplates }));
    assert.equal(seen.includes('implementer'), false);
    assert.equal(seen.length, 7);
    assertOneRef(cfg, 'agents/implementer.json', 'ghost');
    for (const t of ['checked', 'linear', 'software-like']) {
      const errs = cfg.errors.filter((e) => e.file === `templates/${t}.json`);
      assert.equal(errs.length, 1, JSON.stringify(cfg.errors));
      assert.equal(errs[0]!.kind, 'schema');
      assert.ok(errs[0]!.message.includes(reason('implementer')), errs[0]!.message);
      assert.equal(cfg.templates.has(t), false, t);
    }
    assert.ok(cfg.templates.has('qa-like'));
    assert.ok(cfg.templates.has('spec-like'));
    assert.equal(cfg.errors.length, 4, JSON.stringify(cfg.errors));
  });

  it("a profile's model missing from endpoints.json is not an error at load (7b reports it)", () => {
    const profiles = basicJson('esa-profiles.json');
    profiles.flash.model = 'Not-On-Endpoints-7B';
    const cfg = loadWith({ esaProfiles: profiles });
    assert.deepEqual(cfg.errors, []);
    assert.ok(cfg.agents.has('reviewer'));
    assert.equal(cfg.esaProfiles.flash!.model, 'Not-On-Endpoints-7B');
  });
});

describe('refs: the ladder\'s types end their roles (D-P19(2))', () => {
  for (const name of ['judge', 'fable']) {
    for (const tool of ['fleet_verdict', 'fleet_answer']) {
      it(`a ${name} type without ${tool} is a ref error and the type is absent`, () => {
        const a = agent(name);
        const cfg = loadWith({ agents: { [name]: { ...a, tools: a.tools.filter((t: string) => t !== tool) } } });
        assertOneRef(cfg, `agents/${name}.json`, tool);
        assert.equal(cfg.agents.has(name), false);
      });
    }
  }
  it('control: the basic tree\'s judge and fable load', () => {
    const cfg = loadWith({});
    assert.ok(cfg.agents.has('judge') && cfg.agents.has('fable'));
  });
});

describe('refs: every agent- or judge-performed node can complete (D-P19(2))', () => {
  const linear = (): any => basicJson('templates/linear.json');
  it('`by: judge` on a produce node (a judge gets no verdict there, only escalate) drops the template with a ref error', () => {
    const t = linear();
    t.nodes[0].by = 'judge';
    const cfg = loadWith({ templates: { linear: t } });
    assertOneRef(cfg, 'templates/linear.json', 'only fleet_escalate');
    assert.equal(cfg.templates.has('linear'), false);
  });
  it('a node by a type that lists no fleet_handoff drops the template', () => {
    const a = agent('implementer');
    const cfg = loadWith({ agents: { implementer: { ...a, tools: a.tools.filter((t: string) => t !== 'fleet_handoff') } } });
    assertOneRef(cfg, 'templates/linear.json', 'implementer');
    assert.equal(cfg.templates.has('linear'), false);
  });
  it('a node by a script fleetd has no runner for drops the template with a ref error', () => {
    const t = linear();
    t.nodes[2].by = 'script:nosuch';
    const cfg = loadWith({ templates: { linear: t } });
    assertOneRef(cfg, 'templates/linear.json', 'script:nosuch');
    assert.equal(cfg.templates.has('linear'), false);
  });
  it('a check by an external fleetd does not poll (only external:ci, 2026-11-15) drops the template with a ref error', () => {
    const t = linear();
    t.nodes[2] = { ...t.nodes[2], function: 'check', by: 'external:dependabot' };
    const cfg = loadWith({ templates: { linear: t } });
    assertOneRef(cfg, 'templates/linear.json', 'external:dependabot');
    assert.equal(cfg.templates.has('linear'), false);
  });
  it('control: the basic tree\'s templates load', () => {
    assert.ok(loadWith({}).templates.has('linear'));
  });
});

describe('refs: ask_rung needs a performer that can ask (D-P7, owner 2026-11-15)', () => {
  const linear = (): any => basicJson('templates/linear.json');
  it('on a node by an agent type that lists fleet_ask, the template loads', () => {
    const t = linear();
    t.nodes[0].ask_rung = 'fable';
    const cfg = loadWith({ templates: { linear: t } });
    assert.deepEqual(cfg.errors, []);
    assert.equal(cfg.templates.get('linear')!.nodes[0]!.ask_rung, 'fable');
  });
  it('a type without fleet_ask drops the template with a ref error', () => {
    const t = linear();
    t.nodes[0].ask_rung = 'fable';
    const a = agent('implementer');
    const cfg = loadWith({ templates: { linear: t }, agents: { implementer: { ...a, tools: a.tools.filter((x: string) => x !== 'fleet_ask') } } });
    assertOneRef(cfg, 'templates/linear.json', 'does not list fleet_ask');
    assert.equal(cfg.templates.has('linear'), false);
  });
  it('on a node not performed by an agent type (a script) drops the template', () => {
    const t = linear();
    t.nodes[2].ask_rung = 'judge';
    const cfg = loadWith({ templates: { linear: t } });
    assertOneRef(cfg, 'templates/linear.json', 'not performed by a loaded agent type');
    assert.equal(cfg.templates.has('linear'), false);
  });
});

describe('refs: local_equivalent', () => {
  it('naming a local type is accepted', () => {
    const cfg = loadWith({ agents: { 'fact-gatherer': { ...agent('fact-gatherer'), local_equivalent: 'test-writer' } } });
    assert.deepEqual(cfg.errors, []);
    assert.equal(cfg.agents.get('fact-gatherer')!.local_equivalent, 'test-writer');
  });

  it('naming a missing type is a ref error and the type loads without the field', () => {
    const cfg = loadWith({ agents: { 'fact-gatherer': { ...agent('fact-gatherer'), local_equivalent: 'nobody' } } });
    assertOneRef(cfg, 'agents/fact-gatherer.json', 'nobody');
    const fg = cfg.agents.get('fact-gatherer')!;
    assert.ok(fg, 'the type still loads');
    assert.equal(fg.local_equivalent, undefined);
    assert.equal(fg.model, 'opus');
    assert.equal(cfg.errors.length, 1, 'nothing cascades');
    assert.equal(cfg.templates.size, 5);
  });

  it('naming an Anthropic (non-local) type is a ref error and the type loads without the field', () => {
    const cfg = loadWith({ agents: { 'fact-gatherer': { ...agent('fact-gatherer'), local_equivalent: 'judge' } } });
    assertOneRef(cfg, 'agents/fact-gatherer.json', 'judge');
    assert.equal(cfg.agents.get('fact-gatherer')!.local_equivalent, undefined);
    assert.ok(cfg.agents.has('judge'));
    assert.equal(cfg.errors.length, 1);
  });

  it('naming a local type that is itself absent is a ref error; the type loads without the field', () => {
    const cfg = loadWith({
      agents: {
        'test-writer': { ...agent('test-writer'), profile: 'ghost' },
        'fact-gatherer': { ...agent('fact-gatherer'), local_equivalent: 'test-writer' },
      },
    });
    assertOneRef(cfg, 'agents/test-writer.json');
    assertOneRef(cfg, 'agents/fact-gatherer.json', 'test-writer');
    assert.equal(cfg.agents.has('test-writer'), false);
    assert.equal(cfg.agents.get('fact-gatherer')!.local_equivalent, undefined);
  });
});

describe('refs: projects', () => {
  it("a project's account missing is a ref error and the project is absent", () => {
    const cfg = loadWith({ projects: { 'GitHub/ioctlLR/composer-meter': { account: 'nobody' } } });
    assertOneRef(cfg, 'projects/GitHub/ioctlLR/composer-meter.json', 'nobody');
    assert.equal(cfg.projects.has('GitHub/ioctlLR/composer-meter'), false);
    assert.ok(cfg.projects.has('local/afward/scratch'));
  });

  it("a project whose account file failed to load is a ref error too (cascade)", () => {
    const cfg = loadWith({ accounts: { owner: { ...account('owner'), wait_class: 'never' } } });
    assert.equal(cfg.accounts.has('owner'), false);
    assertOneRef(cfg, 'projects/local/afward/scratch.json', 'owner');
    assert.equal(cfg.projects.size, 0);
  });
});

describe('refs: accounts (§3 Accounts)', () => {
  it('more than one account with engineer is an error', () => {
    const cfg = loadWith({ accounts: { second: { ...account('second'), engineer: true } } });
    const errs = cfg.errors.filter((e) => e.kind === 'ref' && /engineer/.test(e.message));
    assert.ok(errs.length >= 1, JSON.stringify(cfg.errors));
    assert.ok(errs.every((e) => e.file.startsWith('accounts/')));
    assert.equal(cfg.accounts.size, 2);
  });

  it('no account with engineer is not an error', () => {
    const { engineer: _drop, ...owner } = account('owner');
    const cfg = loadWith({ accounts: { owner } });
    assert.deepEqual(cfg.errors, []);
  });

  it('two accounts sharing a name in names is an error naming it', () => {
    const cfg = loadWith({ accounts: { second: { ...account('second'), names: ['Sam', 'Andy'] } } });
    const errs = cfg.errors.filter((e) => e.kind === 'ref' && e.message.includes('Andy'));
    assert.ok(errs.length >= 1, JSON.stringify(cfg.errors));
    assert.ok(errs.every((e) => e.file.startsWith('accounts/')));
    assert.equal(cfg.accounts.size, 2);
  });

  it('names compare case-insensitively', () => {
    const cfg = loadWith({ accounts: { second: { ...account('second'), names: ['Sam', 'andy'] } } });
    const errs = cfg.errors.filter((e) => e.kind === 'ref' && /andy/i.test(e.message));
    assert.ok(errs.length >= 1, JSON.stringify(cfg.errors));
  });
});
