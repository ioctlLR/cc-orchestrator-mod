// Approval keys (STEP-1-PLAN §2.5, §3 5a "keys", G14).
//
//   scopeKeyOf(call, cls)  the key a task- or type-scope approval is stored under and shown
//                          to the approver. Bash (Claude's `Bash`, pi's `bash`): the first
//                          segment's program plus its first word not starting with `-`
//                          (segmentKey). MCP: `server:tool`. Anything else: the tool name;
//                          file-tool and home-bind keys need the context and are built by
//                          evaluate, as is a grey Bash call's per-segment key (segmentKey).
//   inputKeyOf(call)       "normalised input" for a replacement's one-shot approval:
//                          canonical JSON of call.input, keys sorted at every depth, string
//                          values trimmed, no whitespace.
//
// A Bash call is keyed only through its command: one whose command is not a string, or a
// Bash call not classified 'bash', throws (evaluate denies it before asking for a key), so
// no approval is ever stored under the bare tool name.

import type { Classified } from './classify.ts';
import { splitBash } from './bash.ts';

/** The part of evaluate's ToolCall a key needs. */
export interface KeyedCall {
  readonly tool: string;
  readonly input: unknown;
}

const BASH_TOOLS = new Set(['Bash', 'bash']);

/** One segment's key: program plus first non-option word, or the program alone. */
export function segmentKey(argv: readonly string[]): string {
  const [program, ...rest] = argv;
  if (program === undefined) return '';
  const sub = rest.find((w) => !w.startsWith('-'));
  return sub === undefined ? program : `${program} ${sub}`;
}

export function scopeKeyOf(call: KeyedCall, cls: Classified): string {
  switch (cls.kind) {
    case 'bash':
      return bashKey(cls.command);
    case 'mcp':
      return `${cls.server}:${cls.tool}`;
    default:
      if (BASH_TOOLS.has(call.tool)) throw new TypeError(`scopeKeyOf: ${call.tool} classified ${cls.kind}, not bash`);
      return call.tool;
  }
}

function bashKey(command: unknown): string {
  if (typeof command !== 'string') throw new TypeError('scopeKeyOf: a Bash command must be a string');
  const r = splitBash(command);
  const first = 'segments' in r ? r.segments.find((s) => s.length > 0) : undefined;
  // No readable program: the whole command is the narrowest key there is.
  return first === undefined ? command.trim() : segmentKey(first);
}

export function inputKeyOf(call: KeyedCall): string {
  return canonical(call.input);
}

function canonical(v: unknown): string {
  if (typeof v === 'string') return JSON.stringify(v.trim());
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonical(x))).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}
