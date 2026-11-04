// Sub-item 4h: a handoff fleetd builds from a Claude transcript (STEP-2-PLAN §2.8 4h, G445, G458; DESIGN §7 "a
// handoff a worker did not write is built from the stream-json transcript"). The contract is the header of
// test/anthropic/handoff.test.ts.
//
// Used by stop `file`, a crash, an outage and 4k's restart branch. Read from the session's
// `<configDir>/projects/**/<session id>.jsonl` (the newest `.jsonl` there when no session id is given), else from
// the frames fleetd kept in memory (the last MAX_FRAMES, G458). Never throws.
//
// Seams changed from §2.8's sketch: a third `o` argument (frames, sessionId, secrets).
//
// Decided here (the test leaves them open): the last LAST_TEXT_WORDS words of the last assistant text are kept (the
// end of a message is where a worker says where it got to); a <synthetic> message (the engine's own API error
// text) is not the worker's and is skipped; a call's input is shown compactly, depth-capped and cut, so nothing here
// recurses past COMPACT_DEPTH or stringifies an input whole; past HANDOFF_WORDS the oldest calls go first, then the
// text is cut; a transcript file is read up to its last TRANSCRIPT_TAIL_BYTES; the walk under projects/ skips
// symbolic links and stops after WALK_MAX entries.

import fs from 'node:fs';
import path from 'node:path';
import { redact } from './redact.ts';

/** The first line of every built handoff. */
export const HANDOFF_HEADER = 'fleetd built this handoff from the transcript; the worker wrote none';
/** G445's bounds. */
export const LAST_TEXT_WORDS = 600;
export const LAST_CALLS = 30;
export const HANDOFF_WORDS = 1000;

/** How much of a transcript file is read (its end). */
const TRANSCRIPT_TAIL_BYTES = 16 * 1024 * 1024;
/** Entries visited under projects/ at most. */
const WALK_MAX = 10_000;
/** A compact input: nesting shown, characters kept, string characters, array items, object keys. */
const COMPACT_DEPTH = 4;
const COMPACT_CHARS = 300;
const COMPACT_STRING = 160;
const COMPACT_ITEMS = 8;
/** `why` is cut to this many words. */
const WHY_WORDS = 100;
const SYNTHETIC = '<synthetic>';

export interface TranscriptOptions {
  /** fleetd's in-memory stream frames (assistant/user frames as parsed JSON), used when no transcript file is found. */
  frames?: readonly unknown[];
  /** The engine's session id: read the `<sessionId>.jsonl` anywhere under projects/. */
  sessionId?: string;
  /** redact.ts's secretForms(token): cut from the result. */
  secrets?: readonly string[];
}

type Rec = Record<string, unknown>;
const isObj = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

interface Gathered { text: string | undefined; calls: { name: string; input: unknown }[] }

/** The handoff text: HANDOFF_HEADER, `why`, the last assistant text (≤ LAST_TEXT_WORDS words), then the last
 *  LAST_CALLS tool calls (name and compact input), ≤ HANDOFF_WORDS words in all, no citations; undefined when neither
 *  the transcript nor the frames hold an assistant text or a tool call. */
export function transcriptHandoff(configDir: string, why: string, o: TranscriptOptions = {}): string | undefined {
  try {
    let g: Gathered | undefined;
    const file = findTranscript(configDir, o.sessionId);
    if (file !== undefined) g = gather(readLines(file));
    if (g === undefined && o.frames !== undefined) g = gather(o.frames);
    if (g === undefined) return undefined;
    return redact(compose(g, typeof why === 'string' ? why : ''), o.secrets ?? []);
  } catch {
    return undefined;
  }
}

// ---- finding and reading the transcript ------------------------------------------------------------------------

function findTranscript(configDir: string, sessionId: string | undefined): string | undefined {
  const root = path.join(configDir, 'projects');
  const want = sessionId !== undefined && sessionId !== '' && !sessionId.includes('/') ? `${sessionId}.jsonl` : undefined;
  let newest: { file: string; mtime: number } | undefined;
  const stack = [root];
  let seen = 0;
  while (stack.length > 0 && seen < WALK_MAX) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (++seen > WALK_MAX) break;
      const f = path.join(dir, e.name);
      if (e.isDirectory()) { stack.push(f); continue; }
      if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
      if (want !== undefined) {
        if (e.name === want) return f;
        continue;
      }
      let mtime: number;
      try { mtime = fs.lstatSync(f).mtimeMs; } catch { continue; }
      if (newest === undefined || mtime > newest.mtime) newest = { file: f, mtime };
    }
  }
  return newest?.file;
}

/** The file's lines (its last TRANSCRIPT_TAIL_BYTES), each parsed; a line that is not JSON is skipped. */
function readLines(file: string): unknown[] {
  let text: string;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    let n = 0;
    while (n < len) {
      const got = fs.readSync(fd, buf, n, len - n, size - len + n);
      if (got === 0) break;
      n += got;
    }
    text = buf.toString('utf8', 0, n);
    if (len < size) text = text.slice(text.indexOf('\n') + 1);   // a cut first line is dropped
  } catch {
    return [];
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* nothing */ }
  }
  const out: unknown[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try { out.push(JSON.parse(line)); } catch { /* malformed or too deep: skipped */ }
  }
  return out;
}

// ---- what the frames hold ---------------------------------------------------------------------------------------

function gather(frames: readonly unknown[]): Gathered | undefined {
  let text: string | undefined;
  const calls: { name: string; input: unknown }[] = [];
  for (const f of frames) {
    if (!isObj(f) || f.type !== 'assistant') continue;
    const m = f.message;
    if (!isObj(m) || m.model === SYNTHETIC || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (!isObj(b)) continue;
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '') text = b.text;
      else if (b.type === 'tool_use' && typeof b.name === 'string') {
        calls.push({ name: b.name, input: b.input });
        if (calls.length > LAST_CALLS) calls.shift();
      }
    }
  }
  if (text === undefined && calls.length === 0) return undefined;
  return { text, calls };
}

const wordsOf = (s: string): string[] => s.split(/\s+/).filter(Boolean);

function compose(g: Gathered, why: string): string {
  const whyWords = wordsOf(why).slice(0, WHY_WORDS);
  const head = [HANDOFF_HEADER, whyWords.length > 0 ? `Why: ${whyWords.join(' ')}` : 'Why: not given'];
  let textWords = g.text === undefined ? [] : wordsOf(g.text);
  if (textWords.length > LAST_TEXT_WORDS) textWords = textWords.slice(-LAST_TEXT_WORDS);
  let calls = g.calls.map((c) => `- ${oneLine(c.name).slice(0, 200)} ${compact(c.input)}`);
  const count = (): number => head.reduce((n, l) => n + wordsOf(l).length, 0) + textWords.length + 3
    + calls.reduce((n, l) => n + wordsOf(l).length, 0);
  while (count() > HANDOFF_WORDS && calls.length > 0) calls = calls.slice(1);
  const over = count() - HANDOFF_WORDS;
  if (over > 0) textWords = textWords.slice(Math.min(textWords.length, over));
  const parts = [...head];
  if (textWords.length > 0) parts.push('', 'The last text:', textWords.join(' '));
  if (calls.length > 0) parts.push('', `The last ${calls.length} tool calls:`, ...calls);
  return parts.join('\n');
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ');

/** A short, depth-capped rendering of a tool input; never recurses past COMPACT_DEPTH. */
function compact(v: unknown): string {
  const s = render(v, 0);
  return s.length > COMPACT_CHARS ? `${s.slice(0, COMPACT_CHARS)}…` : s;
}

function render(v: unknown, depth: number): string {
  if (typeof v === 'string') {
    const t = oneLine(v);
    return JSON.stringify(t.length > COMPACT_STRING ? `${t.slice(0, COMPACT_STRING)}…` : t);
  }
  if (typeof v === 'number' || typeof v === 'boolean' || v === null) return String(v);
  if (v === undefined) return '';
  if (typeof v !== 'object') return typeof v;
  if (depth >= COMPACT_DEPTH) return Array.isArray(v) ? '[…]' : '{…}';
  if (Array.isArray(v)) {
    const items = v.slice(0, COMPACT_ITEMS).map((x) => render(x, depth + 1));
    return `[${items.join(', ')}${v.length > COMPACT_ITEMS ? ', …' : ''}]`;
  }
  const keys = Object.keys(v);
  const items = keys.slice(0, COMPACT_ITEMS).map((k) => `${oneLine(k).slice(0, 60)}: ${render((v as Rec)[k], depth + 1)}`);
  return `{${items.join(', ')}${keys.length > COMPACT_ITEMS ? ', …' : ''}}`;
}
