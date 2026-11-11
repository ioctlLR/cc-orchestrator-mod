// Sub-item 3k: the Anthropic agent types' prompts, skills and type files in config.example/ (STEP-3-PLAN §3 3k, §0
// "Stale prose", §1 "Role text is fleetd's"; DESIGN §4 Card scoping, Escalation, Revisions, §6 Prose and guards,
// Minimal context, Read-only types, §11a; G434, G472–G477, G492, G493, G497, G504, G505, G522). Fake only: no token,
// no API. Prose quality is not pinned (that is L1–L3's job, G496); only what can be checked mechanically.
//
// Seam: no new module. The files under test are config.example/{agents,prompts,skills}/ and their copy
// test/fixtures/config/stack/; the loader (src/config/load.ts) for P8; ClaudeBackend's launch (via
// test/anthropic/claude-rig.ts and the fake `claude`) for P9; role.ts's endings and launch.ts's toolsFor as the
// oracle for which outcome tools a type may name.
//
// The Anthropic types (model set, no profile): judge and fable (performer `check`: template check nodes and the
// ladder's rungs, plan §0 "The stubs a type gets"), fact-gatherer, spec-writer and card-writer (performer `produce`),
// haiku (performer `none`, G449).
//
// Rules pinned here:
// P1  config.example's agents/prompts/skills/templates load with no ConfigError (overlaid on the stack fixture,
//     which carries what config.example leaves out: endpoints, profiles, policy, loops) [plan 3k "config.example
//     loads"]. Every Anthropic type's system_prompt_file exists, is a regular file and non-empty, and every skill
//     it declares is a loaded skill [plan 3k].
// P2  test/fixtures/config/stack/{agents,prompts,skills,templates} is byte-identical to config.example's [plan 3k
//     names `test/fixtures/config/stack/` as "the copy"; proposed G576].
// P3  Agent types [plan 3k "agent types"]: judge, fable and the three producers declare Write (G472); haiku declares
//     no tool; judge and fable max_turns 50 (G493); effort `high` on judge and the producers, none on fable (G492);
//     judge declares review and card-scoping, card-writer card-scoping (G504).
// P4  skills/card-scoping.md carries DESIGN §4's five card-scoping rules verbatim (read from DESIGN.md, whitespace
//     folded) (G504).
// P5  Nothing contradicts role.ts's lines (RL1–RL4; G477; DESIGN §4 Escalation). Only negatives: the endings and
//     user_only are fleetd's per-call role text, so a prompt is not required to repeat them (plan 3k). Every fleet_
//     tool a type's prompt or skills name is in its --tools (toolsFor: the fleet tools each type lists, for its role:
//     the check set for judge and fable, the produce set for producers, [] for haiku); Fable's never names user_only (role.ts gives it only on the judge
//     rung; ladder.ts nextRung reads it only from the judge); haiku's names no fleet_ tool. A skill names no fleet_
//     tool at all: review.md is shared by the judge (check) and the local reviewer (ends with fleet_handoff),
//     card-scoping.md by the judge and the card writer [proposed G577].
// P6  Outputs each node produces [plan 3k "What each carries"; G473–G475, G482, G505; DESIGN §4 Revisions]:
//     spec-writer names spec.md and fleet_ask; card-writer names cards.json, a card-<n>.md file and delta.json;
//     fact-gatherer names fleet_ask and writes no fact-sheet.json (G473: the handoff's citations are the sheet);
//     the judge names the `revised` field (backticked or `revised:`; a reviser's fleet_verdict field, its file written
//     to the artifact dir).
// P7  No prompt or declared skill of an Anthropic type contains a phrase a guard owns (G497's deny list: "never run",
//     "do not edit code", "change nothing", plus "never edit code", today's fact-gatherer wording of the same
//     guard), and review.md no longer speaks of a shell (§0 "Stale prose": judges hold no Bash). Case-insensitive.
// P8  G522, G575: once any agent type declares local_equivalent, a config with no `haiku` type, or whose haiku
//     system_prompt_file is missing or unreadable, gets exactly one ConfigError of kind `ref` naming haiku, on each
//     declaring type's file (here agents/fact-gatherer.json); the loader is never fatal, so "refuse" is an error
//     entry. Controls: the same overlay with haiku intact loads with no such error; no local_equivalent and no haiku
//     loads with no such error (existing fixtures stay loadable). New loader behaviour: today the loader opens no
//     prompt file. The unreadable case is skipped when running as root.
// P9  Wiring on the fake (§11a; G434; backend.ts #prompt): for each Anthropic type launched with its performer's
//     node (check → judge-tests, produce → facts) and config.example's type, prompt and skills, the fake records a
//     --system-prompt-file whose content starts with the type's prompt and then holds each declared skill in order,
//     and --tools = toolsFor(type, performer), which holds Write exactly when the type declares it. Haiku is not
//     launched through ClaudeBackend; its head reaches haiku() through wire.ts's systemHead (pinned by
//     test/ports/haiku-chooser.test.ts and test/wakes/digester.test.ts on a stub head, and P2 here for the file).
//
// Fails today (before 3k): P3 Write, max_turns, skills (P3 effort passes); P4 (no card-scoping.md); P6 all four;
// P7 judge ("change nothing"), fact-gatherer ("never run", "never edit code"), review.md ("shell"); P8's three
// refusals (not built).
// P1, P2, P9 and the controls pass today and guard the change.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../../src/config/load.ts';
import type { AgentType } from '../../src/config/types.ts';
import { toolsFor, type Performer } from '../../src/anthropic/launch.ts';
import type { FleetRole } from '../../src/policy/classify.ts';
import { validateTemplates } from '../../src/templates/validate.ts';
import { basicJson, copyBasic, loadDeps } from '../helpers/config-tree.ts';
import { STACK_CONFIG } from '../helpers/stack-config.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { P, launchAt, rig, scenario, waitReport, type Rig } from './claude-rig.ts';

const REPO = path.resolve(import.meta.dirname, '..', '..', '..');
const EXAMPLE = path.join(REPO, 'config.example');
const DESIGN = path.join(REPO, 'DESIGN.md');
const COPIED = ['agents', 'prompts', 'skills', 'templates'] as const;

const CHECK_TYPES = ['judge', 'fable'] as const;
const PRODUCE_TYPES = ['fact-gatherer', 'spec-writer', 'card-writer'] as const;
const ANTHROPIC = [...CHECK_TYPES, ...PRODUCE_TYPES, 'haiku'] as const;
const performerOf = (t: string): Performer =>
  (CHECK_TYPES as readonly string[]).includes(t) ? 'check' : (PRODUCE_TYPES as readonly string[]).includes(t) ? 'produce' : 'none';

/** D-P19(2): every role a type of this performer can hold (a judge or Fable also sits on the ladder's rungs). */
const rolesOf = (p: Performer): FleetRole[] => p === 'check'
  ? [{ node: 'judge-tests', fn: 'check', performer: { kind: 'judge' } }, { node: '@escalation', fn: 'check', performer: { kind: 'judge' } },
    { node: '@question', fn: 'check', performer: { kind: 'judge' } }]
  : p === 'produce' ? [{ node: 'facts', fn: 'produce', performer: { kind: 'agent' } }] : [];
const agentJson = (t: string): AgentType => JSON.parse(fs.readFileSync(path.join(EXAMPLE, 'agents', `${t}.json`), 'utf8'));
const read = (rel: string): string => fs.readFileSync(path.join(EXAMPLE, rel), 'utf8');
const promptOf = (t: string): string => read(agentJson(t).system_prompt_file);
const skillsOf = (t: string): string[] => agentJson(t).skills.map((s) => read(`skills/${s}.md`));
/** The type's prompt and its skills, as the agent reads them. */
const textOf = (t: string): string => [promptOf(t), ...skillsOf(t)].join('\n\n');
const fold = (s: string): string => s.replace(/\s+/g, ' ').trim();
const fleetTools = (s: string): string[] => [...new Set(s.match(/\bfleet_[a-z_]+/g) ?? [])];

function filesUnder(root: string, rel = ''): string[] {
  const out: string[] = [];
  for (const d of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = path.join(rel, d.name);
    if (d.isDirectory()) out.push(...filesUnder(root, r));
    else out.push(r);
  }
  return out.sort();
}

/** The stack fixture with config.example's agents, prompts, skills, templates and accounts copied over it. */
function exampleTree(): string {
  const dir = tmpDir('fleetd-prompts-');
  fs.cpSync(STACK_CONFIG, dir, { recursive: true });
  for (const sub of [...COPIED, 'accounts']) fs.cpSync(path.join(EXAMPLE, sub), path.join(dir, sub), { recursive: true });
  return dir;
}

describe('P1 config.example loads; every Anthropic type\'s prompt and skills exist', () => {
  it('loads with no ConfigError', () => {
    const cfg = loadConfig(exampleTree(), loadDeps({ validateTemplates }));
    assert.deepEqual(cfg.errors, []);
    for (const t of ANTHROPIC) assert.ok(cfg.agents.has(t), `agent type ${t} loaded`);
    assert.equal(cfg.agents.get('haiku')?.model, 'haiku', 'the haiku type exists (G522)');
  });

  for (const t of ANTHROPIC) {
    it(`${t}: its prompt file is a non-empty file and its skills are loaded`, () => {
      const dir = exampleTree();
      const cfg = loadConfig(dir, loadDeps({ validateTemplates }));
      const type = cfg.agents.get(t);
      assert.ok(type, `${t} loaded`);
      const file = path.resolve(dir, type.system_prompt_file);
      assert.ok(file.startsWith(dir + path.sep), 'the prompt file is inside the config dir');
      assert.ok(fs.lstatSync(file).isFile(), `${type.system_prompt_file} is a regular file`);
      assert.ok(fs.readFileSync(file, 'utf8').trim().length > 0, `${type.system_prompt_file} is not empty`);
      for (const s of type.skills) assert.ok(cfg.skills.has(s), `skill ${s} of ${t} is loaded`);
    });
  }
});

describe('P2 the stack fixture is config.example\'s copy', () => {
  for (const sub of COPIED) {
    it(`${sub}/ is byte-identical`, () => {
      const a = filesUnder(path.join(EXAMPLE, sub));
      const b = filesUnder(path.join(STACK_CONFIG, sub));
      assert.deepEqual(b, a, `the same files under ${sub}/`);
      for (const f of a) {
        assert.ok(fs.readFileSync(path.join(STACK_CONFIG, sub, f)).equals(fs.readFileSync(path.join(EXAMPLE, sub, f))), `${sub}/${f} matches`);
      }
    });
  }
});

describe('P3 the agent types', () => {
  it('judge, fable and the producers declare Write; haiku declares no tool (G472)', () => {
    for (const t of [...CHECK_TYPES, ...PRODUCE_TYPES]) assert.ok(agentJson(t).tools.includes('Write'), `${t} declares Write`);
    assert.deepEqual(agentJson('haiku').tools, []);
  });
  it('judge and fable max_turns 50 (G493)', () => {
    for (const t of CHECK_TYPES) assert.equal(agentJson(t).max_turns, 50, t);
  });
  it('effort high on judge and the producers, none on fable (G492)', () => {
    for (const t of ['judge', ...PRODUCE_TYPES]) assert.equal(agentJson(t).effort, 'high', t);
    assert.equal(agentJson('fable').effort, undefined);
  });
  it('judge declares review and card-scoping; card-writer card-scoping (G504)', () => {
    for (const s of ['review', 'card-scoping']) assert.ok(agentJson('judge').skills.includes(s), `judge declares ${s}`);
    assert.ok(agentJson('card-writer').skills.includes('card-scoping'));
  });
});

describe('P4 the card-scoping skill', () => {
  it('carries DESIGN §4\'s five rules verbatim (G504)', () => {
    const design = fs.readFileSync(DESIGN, 'utf8');
    const at = design.indexOf('Card scoping is guidelines and guardrails');
    assert.ok(at >= 0, 'DESIGN §4\'s card-scoping paragraph found');
    const rules = [...design.slice(at).matchAll(/^([1-5])\. (.+)$/gm)].slice(0, 5).map((m) => m[2]!);
    const found = [...design.slice(at).matchAll(/^([1-5])\. (.+)$/gm)].slice(0, 5).map((m) => m[1]);
    assert.deepEqual(found, ['1', '2', '3', '4', '5'], 'DESIGN.md\'s rules numbered 1..5 in order');
    const file = path.join(EXAMPLE, 'skills', 'card-scoping.md');
    assert.ok(fs.existsSync(file), 'create skills/card-scoping.md with DESIGN §4\'s five rules');
    const skill = fold(fs.readFileSync(file, 'utf8'));
    for (const r of rules) assert.ok(skill.includes(fold(r)), `update skills/card-scoping.md to hold DESIGN §4's rule verbatim: ${r}`);
  });
});

describe('P5 nothing contradicts the role lines', () => {
  it('Fable never names user_only', () => {
    assert.doesNotMatch(textOf('fable'), /\buser_only\b/);
  });
  it('every named fleet_ tool is in the type\'s --tools (toolsFor)', () => {
    for (const t of ANTHROPIC) {
      const allowed = rolesOf(performerOf(t)).flatMap((r) => toolsFor(agentJson(t), r)).map((x) => x.replace(/^mcp__fleet__/, ''));
      for (const n of fleetTools(textOf(t))) assert.ok(allowed.includes(n), `${t} names ${n}, which its --tools lack`);
    }
  });
  it('haiku names no fleet_ tool', () => {
    assert.deepEqual(fleetTools(textOf('haiku')), []);
  });
  it('no skill names a fleet_ tool (skills are shared across endings)', () => {
    for (const f of fs.readdirSync(path.join(EXAMPLE, 'skills'))) {
      assert.deepEqual(fleetTools(read(`skills/${f}`)), [], `skills/${f}`);
    }
  });
});

describe('P6 the outputs each node produces', () => {
  it('spec-writer: spec.md, fleet_ask (G474, G505)', () => {
    const s = textOf('spec-writer');
    assert.match(s, /\bspec\.md\b/);
    assert.match(s, /\bmcp__fleet__fleet_ask\b/);
  });
  it('card-writer: cards.json, card-<n>.md, delta.json (G475, G482)', () => {
    const s = textOf('card-writer');
    assert.match(s, /\bcards\.json\b/);
    assert.match(s, /card-(<n>|\d+|\{n\})\.md/);
    assert.match(s, /\bdelta\.json\b/);
  });
  it('fact-gatherer: fleet_ask for what the code cannot answer; no fact-sheet.json (G473)', () => {
    const s = textOf('fact-gatherer');
    assert.match(s, /\bmcp__fleet__fleet_ask\b/);
    assert.doesNotMatch(s, /fact-sheet\.json/);
  });
  it('judge: a revision names the `revised` field (§4 Revisions)', () => {
    assert.match(textOf('judge'), /`revised`|\brevised:/);
  });
});

describe('P7 no guard-owned phrases (G497)', () => {
  const DENY = ['never run', 'do not edit code', 'never edit code', 'change nothing'];
  for (const t of ANTHROPIC) {
    it(`${t}: its prompt and skills hold none of ${JSON.stringify(DENY)}`, () => {
      const s = fold(textOf(t)).toLowerCase();
      for (const d of DENY) assert.ok(!s.includes(d), `${t} contains "${d}"`);
    });
  }
  it('review.md speaks of no shell (judges hold no Bash)', () => {
    assert.doesNotMatch(read('skills/review.md'), /\bshell\b/i);
  });
});

describe('P8 G522: a local_equivalent needs the haiku type and its prompt', () => {
  const withLocalEquivalent = () => ({
    agents: { 'fact-gatherer': { ...basicJson('agents/fact-gatherer.json'), local_equivalent: ['test-writer', 'reviewer'] } },
  });
  const haikuErrors = (dir: string) => loadConfig(dir, loadDeps()).errors.filter((e) => /haiku/.test(e.file + ' ' + e.message));

  it('control: the basic tree\'s ESA targets survive checkAgents (else the rule could not fire)', () => {
    const cfg = loadConfig(copyBasic(tmpDir('fleetd-g522-'), withLocalEquivalent()), loadDeps());
    assert.deepEqual(cfg.agents.get('fact-gatherer')?.local_equivalent, ['test-writer', 'reviewer']);
  });
  /** G575: exactly one `ref` error naming haiku, on the declaring type's file. */
  const refusedOnDeclarer = (dir: string): void => {
    const errs = haikuErrors(dir);
    assert.deepEqual(errs.map((e) => ({ file: e.file, kind: e.kind })), [{ file: 'agents/fact-gatherer.json', kind: 'ref' }],
      JSON.stringify(errs));
  };
  it('no haiku type → one ref error naming haiku on the declaring type', () => {
    const dir = copyBasic(tmpDir('fleetd-g522-'), withLocalEquivalent());
    fs.rmSync(path.join(dir, 'agents', 'haiku.json'));
    refusedOnDeclarer(dir);
  });
  it('haiku type present, its prompt file missing → one ref error naming haiku on the declaring type', () => {
    const dir = copyBasic(tmpDir('fleetd-g522-'), withLocalEquivalent());
    fs.rmSync(path.join(dir, 'prompts', 'haiku.md'));
    refusedOnDeclarer(dir);
  });
  it('haiku type present, its prompt file unreadable → the same error', { skip: process.getuid?.() === 0 && 'running as root' }, () => {
    const dir = copyBasic(tmpDir('fleetd-g522-'), withLocalEquivalent());
    const f = path.join(dir, 'prompts', 'haiku.md');
    fs.chmodSync(f, 0o000);
    try { refusedOnDeclarer(dir); } finally { fs.chmodSync(f, 0o600); }
  });
  it('control: haiku and its prompt present → no haiku error', () => {
    assert.deepEqual(haikuErrors(copyBasic(tmpDir('fleetd-g522-'), withLocalEquivalent())), []);
  });
  it('control: no local_equivalent and no haiku → no haiku error', () => {
    const dir = copyBasic(tmpDir('fleetd-g522-'));
    fs.rmSync(path.join(dir, 'agents', 'haiku.json'));
    fs.rmSync(path.join(dir, 'prompts', 'haiku.md'));
    assert.deepEqual(haikuErrors(dir), []);
  });
});

describe('P9 each prompt reaches --system-prompt-file (fake claude)', () => {
  let r: Rig | undefined;
  afterEach(async () => { await r?.close(); r = undefined; });

  for (const t of [...CHECK_TYPES, ...PRODUCE_TYPES]) {
    const performer = performerOf(t);
    it(`${t} (${performer}): the prompt then its skills, in order; --tools = toolsFor`, async () => {
      r = rig();
      const type = agentJson(t);
      // the backend reads the prompt under paths.configDir and each skill from config().skills (backend.ts #prompt)
      const dst = path.join(r.p.configDir, type.system_prompt_file);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(EXAMPLE, type.system_prompt_file), dst);
      for (const s of type.skills) r.h.cfg.skills.set(s, path.join(EXAMPLE, 'skills', `${s}.md`));
      const end = performer === 'check'
        ? { tool: P('fleet_verdict'), input: { decision: 'accept', notes: 'fine', citations: [] } }
        : { tool: P('fleet_handoff'), input: { outcome: 'done', summary: 's', citations: [] } };
      const l = await launchAt(r, performer === 'check' ? 'judge-tests' : 'facts', [scenario({ turns: [{ steps: [end] }] })], { type });
      const rep = await waitReport(r, (x) => x.turns.length >= 1, 'the first turn');
      assert.deepEqual(rep.argvErrors, [], 'the fake accepted the line');

      const got = fs.readFileSync(rep.flags.systemPromptFile as string, 'utf8');
      const prompt = promptOf(t).trimEnd();
      assert.ok(got.startsWith(prompt), `${t}'s prompt first`);
      let from = prompt.length;
      for (const [i, s] of skillsOf(t).entries()) {
        const at = got.indexOf(s.trim(), from);
        assert.ok(at >= from, `skill ${type.skills[i]} follows, in order`);
        from = at + s.trim().length;
      }

      const tools = toolsFor(type, l.task);
      assert.equal(rep.flags.tools, tools.join(','));
      assert.equal(String(rep.flags.tools).split(',').includes('Write'), type.tools.includes('Write'), 'Write exactly where declared');
      if (type.max_turns !== undefined) assert.equal(rep.flags.maxTurns, type.max_turns, 'the type\'s max_turns');
    });
  }
});
