// ask_parent's input as fleetd's citation groups (STEP-2-PLAN §2.2, §3 1c and 5a; DESIGN §2a X8, §4a; G37).
//
// ESA's ask_parent takes flat citations, `[{ path, lines?: "12-40" }]`, with no groups and no headers (R19 asks
// for fleetd's groups). The policy hook converts them before the gate sees the call, so the gate validates and
// pins them as it does a result tool's: one group headed QUESTION_HEADER, each range "a-b" (or a bare "a") as
// [[a, b]]. A malformed input is refused here with a reason naming what is wrong, and never reaches the gate.
// Bounds and file existence stay the gate's citation validator's. The rest of 5a (max_questions, the harness
// question's reply) is not here.

import type { Citation, CitationGroup } from '../domain.ts';

/** The header of the one group a question's flat citations become. */
export const QUESTION_HEADER = 'The question is about';

const RANGE = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function askParentToGroups(input: unknown):
  { ok: true; question: string; groups: CitationGroup[] } | { ok: false; reason: string } {
  if (!isRecord(input)) return { ok: false, reason: 'ask_parent: the input is not an object' };
  const question = input.question;
  if (typeof question !== 'string' || question.trim() === '') {
    return { ok: false, reason: 'ask_parent: `question` must be a non-empty string' };
  }
  const raw = input.citations;
  if (raw === undefined) return { ok: true, question, groups: [] };
  if (!Array.isArray(raw)) return { ok: false, reason: 'ask_parent: `citations` must be a list' };

  const citations: Citation[] = [];
  for (const [i, c] of raw.entries()) {
    const n = i + 1;
    if (!isRecord(c)) return { ok: false, reason: `ask_parent: citation ${n} is not an object` };
    if (typeof c.path !== 'string' || c.path === '') {
      return { ok: false, reason: `ask_parent: citation ${n} has no path` };
    }
    const out: Citation = { path: c.path };
    if (c.lines !== undefined) {
      const m = typeof c.lines === 'string' ? RANGE.exec(c.lines) : null;
      if (!m) {
        return {
          ok: false,
          reason: `ask_parent: citation ${n} ("${c.path}"): lines ${JSON.stringify(c.lines)} is not a range such as "12-40"`,
        };
      }
      const a = Number(m[1]);
      const b = m[2] === undefined ? a : Number(m[2]);
      out.lines = [[a, b]];
    }
    citations.push(out);
  }
  return { ok: true, question, groups: citations.length > 0 ? [{ header: QUESTION_HEADER, citations }] : [] };
}
