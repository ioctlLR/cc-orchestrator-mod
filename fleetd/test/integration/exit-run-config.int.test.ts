// 3l's harness, non-live: exit-run-world.ts's `anthropic.realConfig` (STEP-3-PLAN §3 3l; the 2026-11-05 evening ruling
// "for L1, exit-run-world.ts:85-96 must not rewrite config.example's prompts and models (realConfig)"; G501, G511).
// Seam: test/integration/exit-run-world.ts
//   export function configureAnthropic(configDir, a: { judgePrompt?, factsPrompt?, realConfig?: RealConfig }): void
//   export interface RealConfig { keepScripted: string[]; scriptedFiles?: Record<string, string> }
// run on a config dir made by test/helpers/stack-config.ts stackConfig (config.example's copy plus the exit run's
// scripted/), with no CLI, no token and no daemon.
//
// Pinned:
//   RC1 realConfig leaves every agents/*.json, prompts/*.md and skills/*.md byte-identical to config.example's (so the
//       live runs use its models, effort, skills, max_turns and prompts); judge stays opus, effort high, its skills.
//   RC2 The default path (judgePrompt and factsPrompt, 4l) still rewrites them: every model-set type to haiku with no
//       effort and no skills, prompts/judge.md and fact-gatherer.md replaced (the control: RC1's comparison would see
//       a rewrite).
//   RC3 realConfig's scripted/: only the kept types' files stay (a cite file like fact-sheet.md stays), the extra
//       files are written; scriptedListsNode (the loop's G511 check) then says real for the dropped types' nodes and
//       scripted for the kept ones. With the default path the stack's scripted files are kept, so under --dev they
//       win over the token (G511): the reason L1 removes them.
//   RC4 (G598) realConfig.prompts replaces the named prompt files and realConfig.agents merges fields into the named
//       types (null deletes); every other file stays config.example's.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { scriptedListsNode } from '../../src/backends/scripted.ts';
import { SCRIPTED_DIR, stackConfig } from '../helpers/stack-config.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { configureAnthropic } from './exit-run-world.ts';

const EXAMPLE = path.resolve(import.meta.dirname, '..', '..', '..', 'config.example');

function stack(): string {
  return stackConfig(path.join(tmpDir('fleetd-rc-'), 'config'), { routerUrl: 'http://127.0.0.1:1', key: 'k'.repeat(32), flashOnly: true });
}

/** [relative path, differs from config.example] for every agents/prompts/skills file. */
function diffs(dir: string): string[] {
  const out: string[] = [];
  for (const sub of ['agents', 'prompts', 'skills']) {
    for (const f of fs.readdirSync(path.join(EXAMPLE, sub))) {
      const rel = path.join(sub, f);
      if (!fs.readFileSync(path.join(dir, rel)).equals(fs.readFileSync(path.join(EXAMPLE, rel)))) out.push(rel);
    }
  }
  return out.sort();
}
const json = (dir: string, rel: string): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8'));
const scripted = (dir: string): string[] => fs.readdirSync(path.join(dir, 'scripted')).sort();

describe('exit-run-world anthropic.realConfig (3l)', () => {
  it('RC1: realConfig keeps config.example\'s types, prompts and skills byte for byte', () => {
    const dir = stack();
    // flashOnly rewrites the two local types' profile, which no live run's Anthropic node reads.
    const before = diffs(dir);
    configureAnthropic(dir, { realConfig: { keepScripted: [] } });
    assert.deepEqual(diffs(dir), before);
    assert.deepEqual(before, ['agents/fixer.json', 'agents/implementer.json'], 'only the local types differ (flashOnly)');
    const judge = json(dir, 'agents/judge.json');
    assert.deepEqual([judge.model, judge.effort, judge.skills, judge.max_turns], ['opus', 'high', ['review', 'card-scoping'], 50]);
    assert.equal(json(dir, 'agents/fact-gatherer.json').model, 'opus');
    assert.equal(json(dir, 'agents/fable.json').model, 'fable');
  });

  it('RC2: without realConfig every model-set type goes to haiku, and the judge and facts prompts are replaced', () => {
    const dir = stack();
    configureAnthropic(dir, { judgePrompt: 'JUDGE TEST PROMPT\n', factsPrompt: 'FACTS TEST PROMPT\n' });
    const changed = diffs(dir);
    for (const rel of ['agents/judge.json', 'agents/fact-gatherer.json', 'agents/fable.json', 'agents/card-writer.json',
      'agents/spec-writer.json', 'prompts/judge.md', 'prompts/fact-gatherer.md']) assert.ok(changed.includes(rel), `${rel} rewritten`);
    const judge = json(dir, 'agents/judge.json');
    assert.deepEqual([judge.model, 'effort' in judge, judge.skills], ['haiku', false, []]);
    assert.equal(fs.readFileSync(path.join(dir, 'prompts', 'judge.md'), 'utf8'), 'JUDGE TEST PROMPT\n');
    assert.ok(scriptedListsNode(dir, 'judge', 'judge-tests'), 'G511: the stack\'s judge.json stays and wins under --dev');
  });

  it('RC3: realConfig keeps only the named scripted files, writes the extra ones; the loop\'s check follows', () => {
    const none = stack();
    assert.deepEqual(scripted(none), fs.readdirSync(SCRIPTED_DIR).sort(), 'the stack copies the exit run\'s scripted/');
    configureAnthropic(none, { realConfig: { keepScripted: [] } });
    assert.deepEqual(scripted(none), ['fact-sheet.md']);
    assert.equal(scriptedListsNode(none, 'fact-gatherer', 'facts'), false, 'L1: facts on the real engine');
    assert.equal(scriptedListsNode(none, 'judge', 'judge-tests'), false, 'L1: judge-tests on the real engine');

    const some = stack();
    const fable = JSON.stringify({ '@escalation': [{ verdict: { decision: 'escalate', notes: 'no Fable in this run' } }] });
    configureAnthropic(some, { realConfig: { keepScripted: ['fact-gatherer', 'judge'], scriptedFiles: { 'fable.json': fable } } });
    assert.deepEqual(scripted(some), ['fable.json', 'fact-gatherer.json', 'fact-sheet.md', 'judge.json']);
    assert.ok(fs.readFileSync(path.join(some, 'scripted', 'judge.json')).equals(fs.readFileSync(path.join(SCRIPTED_DIR, 'judge.json'))));
    assert.equal(fs.readFileSync(path.join(some, 'scripted', 'fable.json'), 'utf8'), fable);
    assert.ok(scriptedListsNode(some, 'judge', 'judge-tests'));
    assert.equal(scriptedListsNode(some, 'judge', 'check-cards'), false, 'a node the kept file does not list stays real');
    assert.ok(scriptedListsNode(some, 'fable', '@escalation'));
  });

  it('RC4: realConfig.prompts and .agents override the named files only (G598)', () => {
    const dir = stack();
    const before = diffs(dir);
    configureAnthropic(dir, { realConfig: {
      keepScripted: [], prompts: { 'judge.md': 'J\n' }, agents: { judge: { model: 'haiku', effort: null, skills: [] } },
    } });
    assert.deepEqual(diffs(dir), [...before, 'agents/judge.json', 'prompts/judge.md'].sort());
    assert.equal(fs.readFileSync(path.join(dir, 'prompts', 'judge.md'), 'utf8'), 'J\n');
    const judge = json(dir, 'agents/judge.json');
    assert.deepEqual([judge.model, 'effort' in judge, judge.skills, judge.max_turns], ['haiku', false, [], 50]);
  });
});
