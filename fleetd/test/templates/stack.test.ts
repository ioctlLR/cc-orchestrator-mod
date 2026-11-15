// Sub-item 9a: the shipped templates and agent types as data (STEP-2-PLAN §3 9a; G55).
// The stack lives in config.example/{templates,agents,prompts,skills}; this fixture tree is a byte-for-byte
// copy (test/fixtures/config/stack/), and this test is what keeps the two from drifting. It checks
// the shape (2a's parseFile), the semantics (4a's validateTemplates) and a full load through the
// loader and the registry, plus the node lists DESIGN §4 pins.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseFile } from '../../src/config/schemas.ts';
import { loadConfig } from '../../src/config/load.ts';
import { validateTemplates } from '../../src/templates/validate.ts';
import { TemplateRegistry } from '../../src/templates/registry.ts';
import type { AgentType, TemplateDef } from '../../src/config/types.ts';
import { loadDeps } from '../helpers/config-tree.ts';

export const STACK = join(import.meta.dirname, '..', 'fixtures', 'config', 'stack');
const EXAMPLE = join(import.meta.dirname, '..', '..', '..', 'config.example');

const jsonFiles = (dir: string): string[] => readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
const mdFiles = (dir: string): string[] => readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
const stem = (f: string): string => f.replace(/\.json$/, '');

function loadTemplate(path: string): TemplateDef {
  const r = parseFile('templates', readFileSync(path, 'utf8'));
  assert.ok(r.ok, `${path}: ${r.ok ? '' : r.message}`);
  return r.value as TemplateDef;
}

function stackTemplates(): Map<string, TemplateDef> {
  return new Map(jsonFiles(join(STACK, 'templates')).map((f) => [stem(f), loadTemplate(join(STACK, 'templates', f))]));
}

function agentTypes(): Set<string> {
  return new Set(jsonFiles(join(STACK, 'agents')).map(stem));
}

const node = (t: TemplateDef, id: string) => t.nodes.find((n) => n.id === id);

describe('the stack config: shape', () => {
  it('every template parses; the set is spec, software, qa, build, deploy', () => {
    assert.deepEqual(jsonFiles(join(STACK, 'templates')), ['build.json', 'deploy.json', 'qa.json', 'software.json', 'spec.json']);
    assert.deepEqual([...stackTemplates().keys()].sort(), ['build', 'deploy', 'qa', 'software', 'spec']);
  });

  it('every agent type parses, and the prompt file it names exists (scout-local shares scout.md)', () => {
    for (const f of jsonFiles(join(STACK, 'agents'))) {
      const r = parseFile('agents', readFileSync(join(STACK, 'agents', f), 'utf8'));
      assert.ok(r.ok, `agents/${f}: ${r.ok ? '' : r.message}`);
      const a = r.value as AgentType;
      assert.equal(a.name, stem(f), `agents/${f}: name must equal the file stem`);
      assert.ok(a.system_prompt_file.startsWith('prompts/') && mdFiles(join(STACK, 'prompts')).includes(a.system_prompt_file.slice('prompts/'.length)),
        `agents/${f}: no ${a.system_prompt_file}`);
    }
  });
});

describe('the stack config: semantics (4a)', () => {
  it('validateTemplates accepts all five templates with no errors', () => {
    const { accepted, errors } = validateTemplates(stackTemplates(), agentTypes());
    assert.deepEqual(errors, []);
    assert.deepEqual(accepted.size, 5);
  });

  it('every by names a local type, judge, user, script:<n> or external:<n>', () => {
    const types = agentTypes();
    for (const [name, t] of stackTemplates())
      for (const n of t.nodes) {
        if (n.by === undefined) continue;
        const known = types.has(n.by) || n.by === 'judge' || n.by === 'user'
          || /^script:.+$/.test(n.by) || /^external:.+$/.test(n.by);
        assert.ok(known, `${name}/${n.id}: unknown by ${n.by}`);
      }
  });
});

describe('the stack config: loads through the loader and the registry', () => {
  it('loadConfig reports no errors; the registry holds all four templates', () => {
    const cfg = loadConfig(STACK, loadDeps({ validateTemplates }));
    assert.deepEqual(cfg.errors, []);
    assert.deepEqual([...cfg.templates.keys()].sort(), ['build', 'deploy', 'qa', 'software', 'spec']);
    const registry = new TemplateRegistry({ accepted: cfg.templates });
    assert.deepEqual(registry.names(), ['build', 'deploy', 'qa', 'software', 'spec']);
    assert.deepEqual(registry.errors, []);
    assert.deepEqual([...cfg.agents.keys()].sort(), [...agentTypes()].sort());
  });

  it('the local types name profiles in esa-profiles.json and the Anthropic types name models in endpoints.json', () => {
    const cfg = loadConfig(STACK, loadDeps({ validateTemplates }));
    const profiles = Object.keys(cfg.esaProfiles);
    const models = Object.keys(cfg.endpoints.anthropic.models);
    for (const [name, a] of cfg.agents) {
      const t = a as unknown as AgentType & { backend: string };
      if (t.backend === 'esa') assert.ok(profiles.includes(t.profile!), `${name}: profile ${t.profile} not in esa-profiles.json`);
      else assert.ok(models.includes(t.model!), `${name}: model ${t.model} not in endpoints.json`);
    }
  });
});

describe('the stack templates: DESIGN §4 node lists', () => {
  const t = stackTemplates();
  const software = t.get('software')!;
  const spec = t.get('spec')!;
  const qa = t.get('qa')!;

  it('software: facts → tests ⇄ judge-tests → implement → review ⇄ fix → pre-judge → judge-card → integrate', () => {
    assert.deepEqual(software.nodes.map((n) => n.id),
      ['facts', 'tests', 'judge-tests', 'implement', 'review', 'fix', 'pre-judge', 'judge-card', 'integrate']);
    assert.equal(node(software, 'judge-tests')!.commit, true);
    assert.deepEqual(node(software, 'judge-tests')!.send_back, ['tests', 'facts']);
    assert.equal(node(software, 'judge-tests')!.rounds, 'test');
    assert.deepEqual(node(software, 'review')!.send_back, ['fix']);
    assert.equal(node(software, 'fix')!.returns_to, 'review');
    assert.equal(node(software, 'pre-judge')!.by, 'script:test');
    assert.equal(node(software, 'judge-card')!.commit, true);
    assert.equal(node(software, 'integrate')!.by, 'script:integrate');
    assert.equal(node(software, 'integrate')!.on_conflict, 'fix');
    assert.deepEqual(software.parent, { template: 'spec', spawn_node: 'spawn-cards' });
  });

  it('software: pre-judge outs the test report judge-card reads; no template-level rounds (policy.json defaults)', () => {
    assert.deepEqual(node(software, 'pre-judge')!.out, ['test-report']);
    assert.ok(node(software, 'judge-card')!.in!.includes('test-report'));
    assert.equal(software.rounds, undefined);
    assert.equal(spec.rounds, undefined);
    assert.equal(qa.rounds, undefined);
  });

  it('spec: facts → draft → approve → decompose → check-cards → spawn/join → land → spawn qa → join → merge approval → merge', () => {
    // Defects are routed at join-qa itself (planJoinRelease, G35): it re-enters at decompose and
    // counts rounds.qa, so the spec has no triage or new-cards nodes of its own.
    assert.deepEqual(spec.nodes.map((n) => n.id), [
      'facts', 'draft', 'approve', 'decompose', 'check-cards', 'spawn-cards', 'join-cards', 'land',
      'spawn-qa', 'join-qa', 'merge-approval', 'merge',
    ]);
    // D-P7 (owner, 2026-11-15): a fact sheet first; the draft's questions go to Fable; approve is the spec approval.
    assert.equal(node(spec, 'facts')!.by, 'fact-gatherer');
    assert.deepEqual(node(spec, 'facts')!.out, ['fact-sheet']);
    assert.deepEqual(node(spec, 'draft')!.in, ['requirements', 'fact-sheet']);
    assert.equal(node(spec, 'draft')!.ask_rung, 'fable');
    assert.equal(node(spec, 'approve')!.approval, 'spec');
    assert.equal(node(spec, 'approve')!.by, 'user');
    assert.deepEqual(node(spec, 'approve')!.send_back, ['draft']);
    assert.equal(node(spec, 'check-cards')!.by, 'judge');
    assert.deepEqual(node(spec, 'check-cards')!.send_back, ['decompose']);
    assert.deepEqual(node(spec, 'decompose')!.out, ['cards[]']);
    assert.deepEqual(node(spec, 'spawn-cards')!.spawn, { template: 'software', over: 'cards[]' });
    assert.equal(node(spec, 'join-cards')!.join, 'spawn-cards');
    assert.equal(node(spec, 'land')!.by, 'script:land');
    assert.deepEqual(node(spec, 'spawn-qa')!.spawn, { template: 'qa', over: 'qa-runs[]' });
    assert.equal(node(spec, 'join-qa')!.join, 'spawn-qa');
    assert.equal(node(spec, 'join-qa')!.out, undefined);
    assert.equal(node(spec, 'merge-approval')!.by, 'user');
    assert.equal(node(spec, 'merge-approval')!.approval, 'merge');
    assert.equal(node(spec, 'merge')!.by, 'script:merge');
  });

  it('qa: the CI wait (land already made the build), the QA commands as facts, the QA run, then triage out the kept defects', () => {
    assert.deepEqual(qa.nodes.map((n) => n.id), ['ci', 'facts', 'qa', 'triage']);
    assert.equal(node(qa, 'ci')!.by, 'external:ci');
    // The QA runner runs the commands the fact sheet cites (owner, 2026-11-06): qa-run carries only kind and head.
    assert.equal(node(qa, 'facts')!.by, 'fact-gatherer');
    assert.deepEqual(node(qa, 'facts')!.out, ['fact-sheet']);
    assert.equal(node(qa, 'qa')!.by, 'qa-runner');
    assert.deepEqual(node(qa, 'qa')!.in, ['qa-run', 'fact-sheet']);
    assert.deepEqual(node(qa, 'qa')!.out, ['raw-defects']);
    assert.equal(node(qa, 'triage')!.by, 'triage');
    assert.ok(node(qa, 'triage')!.in!.includes('raw-defects'));
    assert.ok(node(qa, 'triage')!.out!.includes('triage-summary'));
    // hasDefects (routing.ts) reads any done node's `defects[]` (defects.json, G81): only triage may out it, so a
    // defect triage drops never re-enters the spec.
    assert.deepEqual(qa.nodes.filter((n) => (n.out ?? []).includes('defects[]')).map((n) => n.id), ['triage']);
    assert.deepEqual(qa.parent, { template: 'spec', spawn_node: 'spawn-qa' });
  });
});

describe('the stack agent types: least privilege (DESIGN §3, §6)', () => {
  const READ_ONLY = ['Glob', 'Grep', 'Read'];
  const PRODUCER = [...READ_ONLY, 'Write'].sort();
  const cfg = loadConfig(STACK, loadDeps({ validateTemplates }));
  const tools = (name: string): string[] => {
    const a = cfg.agents.get(name);
    assert.ok(a, `no agent type ${name}`);
    return a.tools.filter((t) => !t.startsWith('fleet_')).sort();
  };
  /** D-P19(2): the fleet tools a type lists. */
  const fleet = (name: string): string[] => cfg.agents.get(name)!.tools.filter((t) => t.startsWith('fleet_')).sort();
  const GIT = ['fleet_git_diff', 'fleet_git_log', 'fleet_git_show', 'fleet_git_status'];

  it('judge and fable read, and write only their artifact dir (the revised file; G472, 3k)', () => {
    for (const n of ['judge', 'fable']) {
      assert.deepEqual(tools(n), PRODUCER, n);
      assert.deepEqual(fleet(n), ['fleet_answer', 'fleet_escalate', 'fleet_verdict', ...GIT].sort(), n);
    }
  });

  it('the Anthropic producers read and write only their output artifacts', () => {
    for (const n of ['fact-gatherer', 'spec-writer', 'card-writer']) {
      assert.deepEqual(tools(n), PRODUCER, n);
      assert.deepEqual(fleet(n), ['fleet_ask', 'fleet_escalate', 'fleet_handoff', ...GIT].sort(), n);
    }
  });

  it('haiku has no tools', () => {
    assert.deepEqual(tools('haiku'), []);
  });

  it('no Anthropic type has Bash or an edit tool', () => {
    for (const [name, a] of cfg.agents) {
      if ((a as unknown as { backend: string }).backend !== 'claude') continue;
      for (const t of ['Bash', 'Edit', 'MultiEdit', 'NotebookEdit'])
        assert.ok(!a.tools.includes(t), `${name} has ${t}`);
    }
  });

  it('the reviewer cannot edit or write', () => {
    const t = tools('reviewer');
    assert.ok(!t.includes('edit') && !t.includes('write'), `reviewer has ${t.join(', ')}`);
    // DESIGN §6: a reviewer limited to its test commands, never unrestricted bash.
    assert.ok((cfg.agents.get('reviewer')!.bash_prefixes ?? []).length > 0, 'reviewer has bash with no prefixes');
  });

  it('every skill an agent type names exists under skills/', () => {
    for (const [name, a] of cfg.agents)
      for (const s of a.skills) assert.ok(cfg.skills.has(s), `${name}: skill ${s} not in skills/`);
  });
});

describe('config.example and the fixture copy do not drift', () => {
  it('every config.example template, agent, prompt and skill is byte-identical to the fixture', () => {
    for (const dir of ['templates', 'agents', 'prompts', 'skills']) {
      const inExample = readdirSync(join(EXAMPLE, dir)).sort();
      const inFixture = readdirSync(join(STACK, dir)).sort();
      assert.deepEqual(inFixture, inExample, `${dir}: file lists differ`);
      for (const f of inExample) {
        const a = readFileSync(join(EXAMPLE, dir, f));
        const b = readFileSync(join(STACK, dir, f));
        assert.ok(a.equals(b), `${dir}/${f} differs between config.example and the fixture`);
      }
    }
  });
});
