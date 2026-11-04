// Sub-item 4h: the handoff fleetd builds from a Claude transcript (src/anthropic/handoff.ts; STEP-2-PLAN §2.8 4h,
// G445, G458, G464; DESIGN §7 "a handoff a worker did not write is built from the stream-json transcript").
//
// H1  From `<configDir>/projects/**/<sessionId>.jsonl` (4c's fake writes the engine's layout: one JSON object per
//     line, `{ type: 'assistant' | 'user', message: { role, content: [...] }, ... }`); with no sessionId, the newest
//     `.jsonl` under projects/. Else from `o.frames` (the same shapes, as fleetd kept them). Else undefined.
// H2  The text: HANDOFF_HEADER first, then `why`; the last assistant text (≤ LAST_TEXT_WORDS words); then the last
//     LAST_CALLS tool calls, each its name and a compact form of its input; ≤ HANDOFF_WORDS words in all; no
//     citations (it is a string).
// H3  Never throws: a missing dir, malformed lines, an input nested deeper than JSON.stringify can take (G464), a
//     non-object line. A deep call is still listed by name.
// H4  `o.secrets` (redact.ts's secretForms) are cut from the result, as is any `sk-ant-` shape.
//
// Gaps (proposed defaults, taken here): the third argument (frames, sessionId, secrets) is added to §2.8's
// signature; which 600 words of a longer text are kept is not pinned (only the bound and that it is its text); the
// compact input's exact format is not pinned (only that a call's distinctive input value appears for a short input).

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { transcriptHandoff, HANDOFF_HEADER, LAST_CALLS, LAST_TEXT_WORDS, HANDOFF_WORDS } from '../../src/anthropic/handoff.ts';
import { secretForms } from '../../src/anthropic/redact.ts';
import { FAKE_TOKEN } from '../helpers/fake-claude.ts';

let dir: string;
// mkdtemp, not tmpDir: tmpDir's `after` would attach to the beforeEach hook and remove the dir before the test.
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleetd-claude-handoff-'))); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const words = (s: string): number => s.split(/\s+/).filter(Boolean).length;
const assistantText = (text: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const toolUse = (name: string, input: unknown, id = `toolu_${name}`) =>
  ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const toolResult = (id: string) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });

function writeTranscript(session: string, lines: (object | string)[], slug = '-tmp-wt'): string {
  const f = path.join(dir, 'projects', slug, `${session}.jsonl`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  return f;
}

describe('H1 where it reads from', () => {
  it('the session\'s transcript under projects/**', () => {
    writeTranscript('sess-1', [assistantText('I read the file and found the bug in parse().'), toolUse('Read', { file_path: '/wt/src/a.ts' }), toolResult('toolu_Read')]);
    const h = transcriptHandoff(dir, 'stopped by fleetd', { sessionId: 'sess-1' });
    assert.ok(h !== undefined);
    assert.ok(h.startsWith(HANDOFF_HEADER), 'the header first');
    assert.match(h, /stopped by fleetd/);
    assert.match(h, /found the bug in parse\(\)/);
    assert.match(h, /Read/);
    assert.match(h, /\/wt\/src\/a\.ts/, 'a short input is shown');
  });

  it('with a sessionId, that session\'s file, not another', () => {
    writeTranscript('sess-a', [assistantText('ALPHA text')]);
    writeTranscript('sess-b', [assistantText('BRAVO text')], '-other');
    assert.match(transcriptHandoff(dir, 'why', { sessionId: 'sess-a' }) ?? '', /ALPHA/);
    assert.doesNotMatch(transcriptHandoff(dir, 'why', { sessionId: 'sess-a' }) ?? '', /BRAVO/);
  });

  it('with no sessionId, the newest .jsonl', () => {
    const old = writeTranscript('sess-old', [assistantText('OLD text')]);
    const t = new Date(Date.now() - 60_000);
    fs.utimesSync(old, t, t);
    writeTranscript('sess-new', [assistantText('NEW text')]);
    assert.match(transcriptHandoff(dir, 'why') ?? '', /NEW text/);
  });

  it('no transcript: the in-memory frames', () => {
    const h = transcriptHandoff(dir, 'crashed', { frames: [assistantText('FRAMES text'), toolUse('Grep', { pattern: 'needle' })] });
    assert.ok(h?.startsWith(HANDOFF_HEADER));
    assert.match(h ?? '', /FRAMES text/);
    assert.match(h ?? '', /Grep/);
  });

  it('a transcript wins over the frames', () => {
    writeTranscript('s', [assistantText('FILE text')]);
    const h = transcriptHandoff(dir, 'why', { sessionId: 's', frames: [assistantText('FRAMES text')] });
    assert.match(h ?? '', /FILE text/);
    assert.doesNotMatch(h ?? '', /FRAMES text/);
  });

  it('nothing to build from: undefined', () => {
    assert.equal(transcriptHandoff(dir, 'why'), undefined, 'no projects dir');
    assert.equal(transcriptHandoff(path.join(dir, 'missing'), 'why'), undefined, 'no config dir');
    writeTranscript('s', [{ type: 'user', message: { role: 'user', content: 'the first turn' } }]);
    assert.equal(transcriptHandoff(dir, 'why', { sessionId: 's' }), undefined, 'no assistant text or call');
    assert.equal(transcriptHandoff(dir, 'why', { frames: [] }), undefined);
  });
});

describe('H2 shape and bounds (G445)', () => {
  it('the LAST assistant text, at most LAST_TEXT_WORDS words', () => {
    const long = Array.from({ length: LAST_TEXT_WORDS + 400 }, (_x, i) => `w${i}`).join(' ');
    writeTranscript('s', [assistantText('EARLIER text never shown'), assistantText(long)]);
    const h = transcriptHandoff(dir, 'why', { sessionId: 's' })!;
    assert.doesNotMatch(h, /EARLIER text/);
    const kept = h.split(/\s+/).filter((x) => /^w\d+$/.test(x));
    assert.ok(kept.length > 0 && kept.length <= LAST_TEXT_WORDS, `kept ${kept.length} words of the text`);
  });

  it('the last LAST_CALLS calls only, the latest kept', () => {
    const lines: object[] = [assistantText('working')];
    for (let i = 1; i <= LAST_CALLS + 10; i++) lines.push(toolUse('Read', { file_path: `/wt/file-${i}.ts` }, `toolu_${i}`), toolResult(`toolu_${i}`));
    writeTranscript('s', lines);
    const h = transcriptHandoff(dir, 'why', { sessionId: 's' })!;
    assert.match(h, new RegExp(`file-${LAST_CALLS + 10}\\.ts`), 'the latest call');
    assert.match(h, /file-11\.ts/, 'the 30th from last');
    assert.doesNotMatch(h, /file-10\.ts/, 'the 31st from last is cut');
    assert.doesNotMatch(h, /file-1\.ts/);
  });

  it('at most HANDOFF_WORDS words in all, header included', () => {
    const lines: object[] = [assistantText(Array.from({ length: 2000 }, () => 'word').join(' '))];
    for (let i = 1; i <= 40; i++) lines.push(toolUse('Grep', { pattern: Array.from({ length: 80 }, (_x, k) => `p${i}x${k}`).join(' ') }, `t${i}`));
    writeTranscript('s', lines);
    const h = transcriptHandoff(dir, 'why', { sessionId: 's' })!;
    assert.ok(words(h) <= HANDOFF_WORDS, `${words(h)} words`);
    assert.ok(h.startsWith(HANDOFF_HEADER));
  });

  it('is plain text with no citations', () => {
    writeTranscript('s', [assistantText('done some')]);
    const h = transcriptHandoff(dir, 'why', { sessionId: 's' });
    assert.equal(typeof h, 'string');
    assert.doesNotMatch(h!, /"citations"/);
  });
});

describe('H3 never throws (G464)', () => {
  it('malformed lines, non-object lines and a deep input are survived; the deep call is still listed', () => {
    let deep = '1';
    for (let i = 0; i < 10_000; i++) deep = `{"a":${deep}}`;
    const deepLine = `{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"tdeep","name":"DeepTool","input":${deep}}]}}`;
    writeTranscript('s', ['not json at all', '42', 'null', '{"type":"assistant"}', '{"type":"assistant","message":{"content":"x"}}', deepLine,
      assistantText('after the deep one')]);
    let h: string | undefined;
    assert.doesNotThrow(() => { h = transcriptHandoff(dir, 'why', { sessionId: 's' }); });
    assert.ok(h !== undefined);
    assert.match(h, /DeepTool/);
    assert.match(h, /after the deep one/);
  });

  it('deep in-memory frames are survived', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 10_000; i++) deep = { a: deep };
    assert.doesNotThrow(() => transcriptHandoff(dir, 'why', { frames: [toolUse('DeepTool', deep)] }));
  });

  it('a configDir that is a file is survived', () => {
    const f = path.join(dir, 'file');
    fs.writeFileSync(f, 'x');
    assert.doesNotThrow(() => transcriptHandoff(f, 'why'));
  });
});

describe('H4 redaction', () => {
  it('the token in a tool input or a text never reaches the handoff', () => {
    writeTranscript('s', [assistantText(`the env had ${FAKE_TOKEN} in it`), toolUse('Grep', { pattern: FAKE_TOKEN })]);
    const h = transcriptHandoff(dir, 'why', { sessionId: 's', secrets: secretForms(FAKE_TOKEN) })!;
    assert.ok(!h.includes(FAKE_TOKEN));
    for (const f of secretForms(FAKE_TOKEN)) assert.ok(!h.includes(f));
  });

  it('an sk-ant- shape is cut even with no secrets given', () => {
    writeTranscript('s', [assistantText('found sk-ant-oat01-SOMEONEELSES-token-here')]);
    assert.ok(!(transcriptHandoff(dir, 'why', { sessionId: 's' }) ?? '').includes('sk-ant-oat01-SOMEONEELSES'));
  });
});
