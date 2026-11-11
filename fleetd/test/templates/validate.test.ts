// Sub-item 4a: template validation and registry (STEP-1-PLAN §2.4, §3 Item 4 "4a", §7 G4, G5, G15, G19, G22;
// DESIGN §0, §4 Templates).
//
// Shape is 2a's: parseFile('templates', text) (src/config/schemas.ts, TemplateSchema) already rejects an unknown
// `function`, a `rounds` outside test/review/qa, a `spawn` without `template` or `over`, unknown keys, missing
// required fields. This file shows each of those once through parseFile and does not re-specify them. 4a is the
// semantic layer on top of an already shape-valid TemplateDef.
//
// Contract this file relies on:
//
//   ../../src/templates/validate.ts
//     validateTemplate(t: TemplateDef, all: ReadonlyMap<string, TemplateDef>, agentTypes: ReadonlySet<string>): string | null
//       The per-template check. null when t is valid; otherwise ONE reason string (the first rule broken; every
//       fixture breaks exactly one). `all` maps template name → def and is what the cross-template rules (spawn,
//       parent) look names up in; it may or may not contain t itself. `agentTypes` is the set of agent type names.
//       Pure: never throws on a shape-valid def, never mutates its arguments.
//     validateTemplates(all: ReadonlyMap<string, TemplateDef>, agentTypes: ReadonlySet<string>):
//         { accepted: Map<string, TemplateDef>; errors: { name: string; reason: string }[] }
//       The one validation path: 2b's loader injects it (agentTypes = the loaded agent names) and the registry is
//       built from its result. Applies validateTemplate to each template against the surviving set, repeating to a
//       fixpoint: a template whose spawn or parent names a rejected template is rejected too, with reason
//       spawn-template-missing or parent-missing. `accepted` holds the survivors under their keys; `errors` has
//       exactly one entry per rejected template (order not pinned). Never mutates `all`.
//     Reason format: `<code>: <free text>`. The code is stable and pinned below; the free text is not pinned,
//       except that it names the offender: the offending node's id for a node rule (every node-level fixture
//       calls that node "bad"), the parent's spawn_node or template for a parent rule.
//
//   Codes (one rule each; the invalid fixtures are `fixtures/templates/invalid/<code>[--<variant>].json`):
//     duplicate-node           two nodes share an id.
//     by-missing               a produce, check, revise or act node has no `by` (spawn and join nodes need none).
//     by-unknown               `by` is not an agent type in agentTypes, `judge`, `user`, `script:<n>` or
//                              `external:<n>` with <n> non-empty (§4 Templates "Performers").
//     in-unproduced            an `in` artifact is neither the template's `input` nor in the `out` of a node
//                              earlier in list order.
//     send-back-not-check      `send_back` on a node whose function is not check.
//     send-back-unknown        a `send_back` target is not a node of the template.
//     send-back-order          a non-revise `send_back` target is not earlier in list order than the check (itself
//                              included); a revise target (entered only by a send-back, G4, so its own position
//                              does not matter: software-like's review → fix is later) is refused when its
//                              `returns_to` names a node later than the check, i.e. the loop would skip forward.
//                              A revise target whose `returns_to` is absent or names no node is left to the
//                              returns-to-* rules, not this one.
//     returns-to-missing       a revise node has no `returns_to`.
//     returns-to-not-check     `returns_to` names a node that is not a check of the template (or no node).
//     commit-not-gate          `commit: true` on a node that is not a check performed by `judge` (§0 gate).
//     spawn-missing            a spawn node has no `spawn`.
//     spawn-template-missing   `spawn.template` is not in `all`.
//     join-not-spawn           a join node's `join` is absent, names no node, or names a node that is not a spawn.
//     parent-missing           `parent.template` is not in `all`.
//     parent-spawn-node        `parent.spawn_node` is not a node of the parent, not a spawn node, or a spawn of a
//                              template other than t.name (G5).
//     approval-not-user-check  `approval` on a node that is not a check performed by `user` (G15).
//   Not pinned here (left to the implementer, untested): `on_conflict` targets, `rounds` on a non-check, `spawn`
//   or `join` keys on nodes of other functions, `spawn.over` being produced earlier.
//
//   ../../src/templates/registry.ts
//     class TemplateRegistry
//       constructor(set: { accepted: ReadonlyMap<string, TemplateDef>; errors?: readonly { name: string; reason: string }[] })
//         Wraps validateTemplates' result (or a config's already-validated `templates` map with no errors); it does
//         no validation of its own.
//       get(name): TemplateDef | undefined
//       names(): string[]                      the accepted names, sorted.
//       readonly errors: readonly { name: string; reason: string }[]   the set's errors, [] when none were given.
//       snapshot(name): TemplateDef | undefined
//         A deep copy (JSON-safe: it is stored as the pipeline's `template_def` TEXT column, §2.3), independent of
//         the registry and of the def passed in, so a later file edit (a new registry) never changes a running
//         pipeline (§8 attempts carry "the template definitions in force").

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseFile } from '../../src/config/schemas.ts';
import type { TemplateDef } from '../../src/config/types.ts';
import { validateTemplate, validateTemplates } from '../../src/templates/validate.ts';
import { TemplateRegistry } from '../../src/templates/registry.ts';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures');
const TEMPLATES = join(FIXTURES, 'templates');
const INVALID = join(TEMPLATES, 'invalid');
const BASIC_TEMPLATES = join(FIXTURES, 'config', 'basic', 'templates');
const BASIC_AGENTS = join(FIXTURES, 'config', 'basic', 'agents');

const VALID = ['checked', 'linear', 'qa-like', 'software-like', 'spec-like'] as const;

const CODES = [
  'duplicate-node', 'by-missing', 'by-unknown', 'in-unproduced', 'send-back-not-check', 'send-back-unknown',
  'send-back-order', 'returns-to-missing', 'returns-to-not-check', 'commit-not-gate', 'spawn-missing',
  'spawn-template-missing', 'join-not-spawn', 'parent-missing', 'parent-spawn-node', 'approval-not-user-check',
] as const;

// What each fixture's reason must name (see the header): "bad" for node rules, else the parent's reference.
const NAMES: Record<string, string> = {
  'parent-missing': 'no-such-template',
  'parent-spawn-node--not-spawn': 'join-cards',
  'parent-spawn-node--unknown': 'nope',
  'parent-spawn-node--other-template': 'spawn-qa',
};

const jsonFiles = (dir: string): string[] => readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
const stem = (f: string): string => f.replace(/\.json$/, '');

function load(path: string): TemplateDef {
  const r = parseFile('templates', readFileSync(path, 'utf8'));
  assert.ok(r.ok, r.ok ? '' : `${path}: ${r.message}`);
  return r.value as TemplateDef;
}

const AGENT_TYPES: ReadonlySet<string> = new Set(jsonFiles(BASIC_AGENTS).map(stem));

function validSet(): Map<string, TemplateDef> {
  return new Map(VALID.map((n) => [n, load(join(TEMPLATES, `${n}.json`))]));
}

const clone = <T>(v: T): T => structuredClone(v);

const registry = (all: ReadonlyMap<string, TemplateDef>, types: ReadonlySet<string> = AGENT_TYPES): TemplateRegistry =>
  new TemplateRegistry(validateTemplates(all, types));

function assertCode(reason: string | null, code: string, mention?: string): void {
  assert.ok(reason !== null, `expected ${code}, got null`);
  assert.match(reason, new RegExp(`^${code}: `), `expected code ${code}, got: ${reason}`);
  if (mention !== undefined) assert.ok(reason.includes(mention), `reason should name ${mention}: ${reason}`);
}

describe('fixture templates: one source, copied into the basic config tree', () => {
  it('fixtures/templates/*.json and fixtures/config/basic/templates/*.json are byte-identical sets', () => {
    const shared = jsonFiles(TEMPLATES);
    assert.deepEqual(shared, VALID.map((n) => `${n}.json`));
    assert.deepEqual(jsonFiles(BASIC_TEMPLATES), shared);
    for (const f of shared) {
      const a = readFileSync(join(TEMPLATES, f));
      const b = readFileSync(join(BASIC_TEMPLATES, f));
      assert.ok(a.equals(b), `${f} differs between fixtures/templates and fixtures/config/basic/templates`);
    }
  });

  it('every fixture, valid and invalid, is shape-valid, so each invalid one is a semantic rejection', () => {
    for (const f of jsonFiles(TEMPLATES)) load(join(TEMPLATES, f));
    for (const f of jsonFiles(INVALID)) {
      const t = load(join(INVALID, f));
      assert.equal(t.name, stem(f), `${f}: name should equal the file stem`);
    }
  });
});

describe('shape errors are caught by parseFile, before validateTemplate (2a)', () => {
  const linear = (): any => JSON.parse(readFileSync(join(TEMPLATES, 'linear.json'), 'utf8'));
  const spec = (): any => JSON.parse(readFileSync(join(TEMPLATES, 'spec-like.json'), 'utf8'));
  const refused = (doc: unknown): void => {
    assert.equal(parseFile('templates', JSON.stringify(doc)).ok, false);
  };

  it('an unknown function', () => {
    const v = linear();
    v.nodes[0].function = 'review';
    refused(v);
  });

  it('rounds not one of test, review, qa', () => {
    const v = linear();
    v.nodes[0].rounds = 'lint';
    refused(v);
  });

  it('a spawn without template', () => {
    const v = spec();
    delete v.nodes.find((n: any) => n.id === 'spawn-cards').spawn.template;
    refused(v);
  });

  it('a spawn without over', () => {
    const v = spec();
    delete v.nodes.find((n: any) => n.id === 'spawn-cards').spawn.over;
    refused(v);
  });
});

describe('validateTemplate', () => {
  it('accepts every valid fixture (linear, checked, software-like, spec-like, qa-like)', () => {
    const all = validSet();
    for (const [name, t] of all) assert.equal(validateTemplate(t, all, AGENT_TYPES), null, name);
  });

  it('accepts a valid template whether or not `all` contains it', () => {
    const all = validSet();
    const linear = all.get('linear')!;
    all.delete('linear');
    assert.equal(validateTemplate(linear, all, AGENT_TYPES), null);
  });

  it('accepts review sending back to the later revise node fix (send-back-order exempts revise targets)', () => {
    const all = validSet();
    const sw = all.get('software-like')!;
    const ids = sw.nodes.map((n) => n.id);
    assert.ok(ids.indexOf('fix') > ids.indexOf('review'));
    assert.equal(validateTemplate(sw, all, AGENT_TYPES), null);
  });

  it('accepts an external check with no send_back (G22) and a user check with approval merge (G15)', () => {
    const all = validSet();
    assert.equal(validateTemplate(all.get('qa-like')!, all, AGENT_TYPES), null);
    assert.equal(validateTemplate(all.get('spec-like')!, all, AGENT_TYPES), null);
  });

  it('does not mutate its arguments', () => {
    const all = validSet();
    const before = clone([...all]);
    for (const t of all.values()) validateTemplate(t, all, AGENT_TYPES);
    const bad = load(join(INVALID, 'duplicate-node.json'));
    const badBefore = clone(bad);
    validateTemplate(bad, all, AGENT_TYPES);
    assert.deepEqual([...all], before);
    assert.deepEqual(bad, badBefore);
  });

  describe('rejects each invalid fixture with its pinned code, naming the offender', () => {
    for (const f of jsonFiles(INVALID)) {
      const s = stem(f);
      const code = s.split('--')[0]!;
      it(s, () => {
        const t = load(join(INVALID, f));
        const all = validSet().set(t.name, t);
        assertCode(validateTemplate(t, all, AGENT_TYPES), code, NAMES[s] ?? 'bad');
      });
    }
  });

  it('the invalid fixtures cover exactly the pinned codes', () => {
    const seen = new Set(jsonFiles(INVALID).map((f) => stem(f).split('--')[0]));
    assert.deepEqual([...seen].sort(), [...CODES].sort());
    for (const s of Object.keys(NAMES)) assert.ok(jsonFiles(INVALID).includes(`${s}.json`), s);
  });

  it('a by naming an agent type is valid only while the type exists', () => {
    const all = validSet();
    const linear = all.get('linear')!;
    const types = new Set(AGENT_TYPES);
    types.delete('implementer');
    assertCode(validateTemplate(linear, all, types), 'by-unknown');
  });

  it('D-P19(2): a node by haiku is refused (by-unknown), even with haiku among the agent types', () => {
    const all = validSet();
    const linear = all.get('linear')!;
    const bad = { ...linear, nodes: linear.nodes.map((n, i) => (i === 0 ? { ...n, by: 'haiku' } : n)) };
    assertCode(validateTemplate(bad, all, new Set([...AGENT_TYPES, 'haiku'])), 'by-unknown');
  });

  it('judge, user, script:<n> and external:<n> are performers without being agent types', () => {
    const all = validSet();
    const none: ReadonlySet<string> = new Set();
    const t: TemplateDef = {
      name: 'performers', input: 'brief', workspace: 'git',
      nodes: [
        { id: 'p', function: 'act', by: 'script:prep', in: ['brief'], out: ['x'] },
        { id: 'j', function: 'check', by: 'judge', in: ['x'], commit: true },
        { id: 'u', function: 'check', by: 'user', in: ['x'] },
        { id: 'e', function: 'check', by: 'external:ci' },
      ],
    };
    assert.equal(validateTemplate(t, all, none), null);
  });

  describe('cross-template rules look names up in `all`', () => {
    it('software-like without spec-like in all → parent-missing', () => {
      const all = validSet();
      all.delete('spec-like');
      assertCode(validateTemplate(load(join(TEMPLATES, 'software-like.json')), all, AGENT_TYPES), 'parent-missing', 'spec-like');
    });

    it('spec-like without software-like in all → spawn-template-missing', () => {
      const all = validSet();
      all.delete('software-like');
      assertCode(validateTemplate(load(join(TEMPLATES, 'spec-like.json')), all, AGENT_TYPES), 'spawn-template-missing', 'spawn-cards');
    });

    it('parent.spawn_node a spawn of a different template → parent-spawn-node', () => {
      const all = validSet();
      const sw = clone(all.get('software-like')!);
      sw.parent = { template: 'spec-like', spawn_node: 'spawn-qa' };   // spawns qa-like
      assertCode(validateTemplate(sw, all, AGENT_TYPES), 'parent-spawn-node', 'spawn-qa');
    });

    it('parent.spawn_node not a spawn node of the parent → parent-spawn-node', () => {
      const all = validSet();
      const sw = clone(all.get('software-like')!);
      sw.parent = { template: 'spec-like', spawn_node: 'decompose' };
      assertCode(validateTemplate(sw, all, AGENT_TYPES), 'parent-spawn-node', 'decompose');
    });
  });
});

describe('validateTemplates: the whole set, the one validation path', () => {
  const names = (m: ReadonlyMap<string, TemplateDef>): string[] => [...m.keys()].sort();
  const reasons = (errors: readonly { name: string; reason: string }[]): Map<string, string> => {
    const m = new Map(errors.map((e) => [e.name, e.reason] as const));
    assert.equal(m.size, errors.length, 'one error per rejected template');
    return m;
  };

  it('accepts the five valid fixtures, unchanged, with no errors', () => {
    const all = validSet();
    const r = validateTemplates(all, AGENT_TYPES);
    assert.deepEqual(names(r.accepted), [...VALID]);
    assert.deepEqual(r.errors, []);
    for (const n of VALID) assert.deepEqual(r.accepted.get(n), all.get(n));
  });

  it('does not mutate the input map', () => {
    const all = validSet();
    all.delete('spec-like');
    const before = clone([...all]);
    validateTemplates(all, AGENT_TYPES);
    assert.deepEqual([...all], before);
  });

  it('a template failing a rule is not accepted, with one error naming it and its reason', () => {
    const all = validSet();
    const bad = load(join(INVALID, 'duplicate-node.json'));
    all.set(bad.name, bad);
    const r = validateTemplates(all, AGENT_TYPES);
    assert.deepEqual(names(r.accepted), [...VALID]);
    assert.equal(r.errors.length, 1);
    assert.equal(r.errors[0]!.name, bad.name);
    assertCode(r.errors[0]!.reason, 'duplicate-node', 'bad');
  });

  it('every invalid fixture is rejected in the set, the valid ones still accepted', () => {
    const all = validSet();
    const files = jsonFiles(INVALID);
    for (const f of files) all.set(stem(f), load(join(INVALID, f)));
    const r = validateTemplates(all, AGENT_TYPES);
    assert.deepEqual(names(r.accepted), [...VALID]);
    const m = reasons(r.errors);
    assert.deepEqual([...m.keys()].sort(), files.map(stem));
    for (const [name, reason] of m) assertCode(reason, name.split('--')[0]!, NAMES[name] ?? 'bad');
  });

  it('a parent missing from the set → that template rejected (parent-missing), the others accepted', () => {
    const all = validSet();
    all.delete('spec-like');
    const r = validateTemplates(all, AGENT_TYPES);
    assert.deepEqual(names(r.accepted), ['checked', 'linear', 'qa-like']);
    const m = reasons(r.errors);
    assert.deepEqual([...m.keys()], ['software-like']);
    assertCode(m.get('software-like')!, 'parent-missing', 'spec-like');
  });

  it('a spawn naming a template missing from the set → rejected (spawn-template-missing), and the cascade follows', () => {
    const all = validSet();
    all.delete('qa-like');
    const r = validateTemplates(all, AGENT_TYPES);
    assert.deepEqual(names(r.accepted), ['checked', 'linear']);
    const m = reasons(r.errors);
    assert.deepEqual([...m.keys()].sort(), ['software-like', 'spec-like']);
    assertCode(m.get('spec-like')!, 'spawn-template-missing', 'spawn-qa');
    assertCode(m.get('software-like')!, 'parent-missing', 'spec-like');
  });

  it('cascade: a template referencing a rejected one is rejected too, to a fixpoint', () => {
    const all = validSet();
    const spec = clone(all.get('spec-like')!);
    spec.nodes.push(clone(spec.nodes[0]!));                 // duplicate id "draft"
    all.set('spec-like', spec);
    const r = validateTemplates(all, AGENT_TYPES);
    assert.deepEqual(names(r.accepted), ['checked', 'linear', 'qa-like']);
    const m = reasons(r.errors);
    assert.deepEqual([...m.keys()].sort(), ['software-like', 'spec-like']);
    assertCode(m.get('spec-like')!, 'duplicate-node', 'draft');
    assertCode(m.get('software-like')!, 'parent-missing', 'spec-like');
  });

  it('cascade over a chain: rejecting the far end rejects every template that leads to it', () => {
    // top spawns mid, mid spawns qa-like; qa-like is made invalid → qa-like, then mid, then top rejected
    // (and spec-like, which also spawns qa-like, and software-like, whose parent is spec-like).
    const all = validSet();
    const qa = clone(all.get('qa-like')!);
    qa.nodes[1]!.by = 'nobody';
    all.set('qa-like', qa);
    const spawner = (name: string, child: string): TemplateDef => ({
      name, input: 'brief', workspace: 'git',
      nodes: [
        { id: 'list', function: 'produce', by: 'implementer', in: ['brief'], out: ['items[]'] },
        { id: 'spawn', function: 'spawn', spawn: { template: child, over: 'items[]' } },
        { id: 'join', function: 'join', join: 'spawn' },
      ],
    });
    all.set('top', spawner('top', 'mid'));
    all.set('mid', spawner('mid', 'qa-like'));
    const r = validateTemplates(all, AGENT_TYPES);
    assert.deepEqual(names(r.accepted), ['checked', 'linear']);
    const m = reasons(r.errors);
    assert.deepEqual([...m.keys()].sort(), ['mid', 'qa-like', 'software-like', 'spec-like', 'top']);
    assertCode(m.get('qa-like')!, 'by-unknown', 'qa');
    assertCode(m.get('mid')!, 'spawn-template-missing', 'spawn');
    assertCode(m.get('top')!, 'spawn-template-missing', 'spawn');
  });

  it('parent.spawn_node a spawn of a different template → rejected with parent-spawn-node', () => {
    const all = validSet();
    const sw = clone(all.get('software-like')!);
    sw.parent = { template: 'spec-like', spawn_node: 'spawn-qa' };
    all.set('software-like', sw);
    const r = validateTemplates(all, AGENT_TYPES);
    assert.equal(r.accepted.has('software-like'), false);
    // spec-like spawns software-like, which is rejected, so spec-like is rejected too.
    assert.equal(r.accepted.has('spec-like'), false);
    const m = reasons(r.errors);
    assertCode(m.get('software-like')!, 'parent-spawn-node', 'spawn-qa');
    assertCode(m.get('spec-like')!, 'spawn-template-missing', 'spawn-cards');
  });

  it('the result does not depend on the order the templates were inserted in', () => {
    const defs = [...validSet()].filter(([n]) => n !== 'qa-like');   // spec-like and software-like cascade out
    const byName = new Map(defs);
    const orders = [
      defs.map(([n]) => n),
      [...defs.map(([n]) => n)].reverse(),
      ['software-like', 'checked', 'linear', 'spec-like'],
    ];
    const results = orders.map((order) =>
      validateTemplates(new Map(order.map((n) => [n, byName.get(n)!] as const)), AGENT_TYPES));
    const first = results[0]!;
    for (const r of results.slice(1)) {
      assert.deepEqual(names(r.accepted), names(first.accepted));
      assert.deepEqual(
        r.errors.map((e) => [e.name, e.reason]).sort(),
        first.errors.map((e) => [e.name, e.reason]).sort());
    }
  });

  it('order independence where a parent-reason rejection sits mid-chain (u spawns t; t has an absent parent and spawns s; s is invalid)', () => {
    const def = (name: string, spawn?: string, parent?: string): TemplateDef => ({
      name, input: 'brief', workspace: 'git',
      ...(parent ? { parent: { template: parent, spawn_node: 'spawn' } } : {}),
      nodes: [
        { id: 'list', function: 'produce', by: name === 's' ? 'nobody' : 'implementer', in: ['brief'], out: ['items[]'] },
        ...(spawn ? [
          { id: 'spawn', function: 'spawn' as const, spawn: { template: spawn, over: 'items[]' } },
          { id: 'join', function: 'join' as const, join: 'spawn' },
        ] : []),
      ],
    });
    const defs = new Map([['s', def('s')], ['t', def('t', 's', 'absent')], ['u', def('u', 't')]]);
    for (const order of [['s', 't', 'u'], ['t', 's', 'u'], ['u', 't', 's']]) {
      const r = validateTemplates(new Map(order.map((n) => [n, defs.get(n)!] as const)), AGENT_TYPES);
      assert.deepEqual(names(r.accepted), [], `order ${order.join(',')}`);
    }
  });

  it('a parent chain cascades: B has an absent parent and spawns C; C\'s parent is B; both rejected', () => {
    const all = validSet();
    const b: TemplateDef = {
      name: 'b', input: 'brief', workspace: 'git',
      parent: { template: 'no-such-template', spawn_node: 'spawn-x' },
      nodes: [
        { id: 'list', function: 'produce', by: 'implementer', in: ['brief'], out: ['items[]'] },
        { id: 'spawn-c', function: 'spawn', spawn: { template: 'c', over: 'items[]' } },
        { id: 'join', function: 'join', join: 'spawn-c' },
      ],
    };
    const c: TemplateDef = {
      name: 'c', input: 'brief', workspace: 'git',
      parent: { template: 'b', spawn_node: 'spawn-c' },
      nodes: [{ id: 'p', function: 'produce', by: 'implementer', in: ['brief'], out: ['x'] }],
    };
    all.set('b', b);
    all.set('c', c);
    const r = validateTemplates(all, AGENT_TYPES);
    assert.equal(r.accepted.has('b'), false);
    assert.equal(r.accepted.has('c'), false);
    const m = reasons(r.errors);
    assertCode(m.get('b')!, 'parent-missing', 'no-such-template');
    assertCode(m.get('c')!, 'parent-missing', 'b');
  });

  it('a by naming an agent type missing from agentTypes → those templates rejected (by-unknown)', () => {
    const types = new Set(AGENT_TYPES);
    types.delete('implementer');
    const r = validateTemplates(validSet(), types);
    assert.equal(r.accepted.has('linear'), false);
    assert.equal(r.accepted.has('checked'), false);
    assert.ok(r.accepted.has('qa-like'));
    const m = reasons(r.errors);
    assert.ok(m.get('linear')!.startsWith('by-unknown: '));
    assert.ok(m.get('checked')!.startsWith('by-unknown: '));
  });
});

describe('TemplateRegistry', () => {
  it('built from validateTemplates: get(name) returns each accepted def, names() is sorted, no errors', () => {
    const all = validSet();
    const reg = registry(all);
    assert.deepEqual(reg.names(), [...VALID]);
    assert.deepEqual(reg.errors, []);
    for (const n of VALID) assert.deepEqual(reg.get(n), all.get(n));
  });

  it('get of an unknown name is undefined, and so is snapshot', () => {
    const reg = registry(validSet());
    assert.equal(reg.get('no-such-template'), undefined);
    assert.equal(reg.snapshot('no-such-template'), undefined);
  });

  it('carries the set\'s errors; rejected templates are absent', () => {
    const all = validSet();
    all.delete('spec-like');
    const set = validateTemplates(all, AGENT_TYPES);
    const reg = new TemplateRegistry(set);
    assert.deepEqual(reg.names(), ['checked', 'linear', 'qa-like']);
    assert.equal(reg.get('software-like'), undefined);
    assert.deepEqual(reg.errors, set.errors);
  });

  it('built from an already-validated map with no errors given: errors is [] and it validates nothing itself', () => {
    const all = validSet();
    const reg = new TemplateRegistry({ accepted: all });
    assert.deepEqual(reg.errors, []);
    assert.deepEqual(reg.names(), [...VALID]);
    const bad = load(join(INVALID, 'duplicate-node.json'));
    const unchecked = new TemplateRegistry({ accepted: new Map([[bad.name, bad]]) });
    assert.deepEqual(unchecked.get(bad.name), bad);
  });

  describe('snapshot: the definition stored on the pipeline at instantiation (template_def)', () => {
    it('is deep-equal to the def and survives a JSON round trip (stored as TEXT)', () => {
      const all = validSet();
      const reg = registry(all);
      for (const n of VALID) {
        const snap = reg.snapshot(n)!;
        assert.deepEqual(snap, all.get(n));
        assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap);
      }
    });

    it('mutating the snapshot changes neither the registry nor a later snapshot', () => {
      const reg = registry(validSet());
      const snap = reg.snapshot('software-like')!;
      snap.nodes[0]!.by = 'reviewer';
      snap.nodes[2]!.send_back!.push('implement');
      snap.parent!.spawn_node = 'join-cards';
      snap.nodes.pop();
      const fresh = load(join(TEMPLATES, 'software-like.json'));
      assert.deepEqual(reg.get('software-like'), fresh);
      assert.deepEqual(reg.snapshot('software-like'), fresh);
    });

    it('mutating the def passed in, or the registry\'s own def, does not change a snapshot already taken', () => {
      const all = validSet();
      const reg = registry(all);
      const snap = reg.snapshot('linear')!;
      const expected = load(join(TEMPLATES, 'linear.json'));
      all.get('linear')!.nodes[1]!.by = 'reviewer';
      reg.get('linear')!.nodes[0]!.out!.push('extra');
      assert.deepEqual(snap, expected);
    });

    it('a file edit (a new registry from the edited def) does not change a snapshot taken before it', () => {
      const before = registry(validSet());
      const snap = before.snapshot('checked')!;
      const edited = validSet();
      const checked = clone(edited.get('checked')!);
      checked.nodes[0]!.by = 'test-writer';
      checked.rounds = { test: 5 };
      edited.set('checked', checked);
      const after = registry(edited);
      assert.equal(after.get('checked')!.nodes[0]!.by, 'test-writer');
      assert.deepEqual(snap, load(join(TEMPLATES, 'checked.json')));
    });
  });
});
