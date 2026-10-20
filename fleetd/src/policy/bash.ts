// splitBash(cmd): the argv of every simple command a Bash string would run, or a reason it
// cannot be read (STEP-1-PLAN §2.5, §3 5a "bash segments", G13). Security-sensitive: the
// policy evaluator matches prefixes and the git deny list against these segments, so every
// construct this file does not understand must end in `unparsable`, never in a guess.
//
// Two phases. The parser (class Parser) walks the source once with a cursor and records
// raw commands (their words, with quoting facts) in source order; a command's slot is
// reserved before its nested commands are parsed, so the first segment is the first
// command written. finish() then turns each raw command into a segment: reserved words,
// leading assignments and wrappers are stripped, and `sh -c` / `eval` scripts are parsed
// into further raw commands appended to the same list.
//
// Grammar subset understood:
//   list      := command (sep command)*        sep: ; & && || | |& newline
//   command   := (word | redirection)* | '(' list ')' | '((' arith '))' | NAME '(' ')'
//   word      := ( plain | \c | '...' | "..." | $'...' | $"..." | $name | ${...} | $(list)
//               | `list` | $((arith)) | $[arith] | <(list) | >(list) )+
//   redirection := [digits | {name}] (< > >> >| <> <& >& &> &>> <<< << <<-) word
//   here-doc bodies are read at the next newline token; an unquoted body is scanned for
//   $(...), backticks, ${...} and arithmetic, and a line of it ending in an odd run of
//   backslashes (which bash joins to the next before comparing the delimiter) is
//   unparsable.
//   `#` starts a comment at the start of a word. Backslash-newline is a line continuation
//   outside single quotes.
//   Reserved words: ! { if then elif else do while until, `function NAME` and `time [-p]
//   [--]` (unquoted) are stripped at a segment's start, repeatedly; a segment of only } fi
//   done esac vanishes; `case` is unparsable (its `pattern)` cannot be balanced without a
//   full grammar).
//   Wrappers stripped (exact name, or /bin/ or /usr/bin/ for the external ones): env,
//   command, exec, builtin, nohup, time, nice, timeout, setsid, stdbuf. Each has an option
//   table; an unknown option, or a consumed word that may expand to several words
//   (unquoted $..., backticks, globs, braces), is unparsable.
//   Shells (sh bash dash zsh ksh mksh ash, by basename; `busybox sh`) with -c, and eval:
//   the script must be literal (no expansion, nothing that may split) and is parsed
//   recursively.
//   Unparsable as well: ${...@P} (prompt expansion runs command substitutions held in a
//   value); a word whose written characters hold `[` and later `$(` or a backtick (test
//   -v, printf -v, read, let, declare and [[ -eq ]] evaluate a subscript in it, running
//   the substitution); a NUL, raw or from $'\0' / $'\x00' / $'\c@' (bash ends the word
//   there); $'\U...' beyond U+10FFFF; nesting deeper than MAX_NEST or MAX_DEPTH.
//
// Known gaps (see evaluate.test.ts's header). Data flow, shared by every type, bash_prefixes
// or not (a prefix list narrows, it does not confine; DESIGN §6, bubblewrap does): a value
// re-evaluated by a builtin or by arithmetic runs a command held in a file the worker
// wrote, as in test -v "$(cat f)", printf -v "$(cat f)" x, echo $(( $(cat f) )),
// echo ${x:$(cat f)}, read x <f; echo $((x)), and any subscript that reaches a builtin
// through a variable's value or a command's output rather than as written (read x <f;
// test -v "$x", or a variable with the integer attribute). For types WITHOUT bash_prefixes
// only (with them each of these is denied as unparsable or unmatched): a program that is an
// expansion ($GIT push, git${IFS}push, $(echo git) push, {git,push}, g?t push); other
// command runners (xargs, sudo, find -exec, trap, coproc, parallel); git configuration from
// the environment or files; [[ ... ]] with parentheses (unparsable); for/select headers stay
// as segments of their own.

export type SplitResult = { segments: string[][] } | { unparsable: string };

/** One shell word after quote removal, with the facts the stripping rules need. */
interface Word {
  text: string; // after quote removal; unexpanded expansions keep their source text
  raw: string; // the source text
  literal: boolean; // holds no expansion of any kind
  split: boolean; // may expand to other than one word (unquoted expansion, glob, brace)
  quoted: boolean; // any quoting or escaping was used
  lit: string; // the characters that reach the value as written; expansions dropped
}

interface RawCmd {
  words: Word[];
  depth: number;
}

type Slots = (RawCmd | null)[];

class Unparsable extends Error {}

const MAX_DEPTH = 16; // sh -c / eval / backtick / here-doc re-parses
const MAX_NEST = 200; // ( ), $( ), <( ) nesting within one source
const META = new Set([' ', '\t', '\n', ';', '&', '|', '<', '>', '(', ')']);
const REDIRECTS = ['<<<', '<<-', '<<', '&>>', '&>', '>>', '>&', '>|', '<>', '<&', '<', '>'];

export function splitBash(cmd: string): SplitResult {
  if (cmd.includes('\0')) return { unparsable: 'the command holds a NUL' };
  try {
    const cmds: Slots = [];
    parseInto(cmd, cmds, 0);
    const segments: string[][] = [];
    for (let n = 0; n < cmds.length; n++) {
      const raw = cmds[n];
      if (!raw) continue;
      const argv = finish(raw, cmds);
      if (argv) segments.push(argv);
    }
    return { segments };
  } catch (e) {
    if (e instanceof Unparsable) return { unparsable: e.message };
    if (e instanceof RangeError) return { unparsable: 'nested too deeply' };
    return { unparsable: `parser error: ${e instanceof Error ? e.message : String(e)}` };
  }
}

function parseInto(src: string, cmds: Slots, depth: number): void {
  if (depth > MAX_DEPTH) throw new Unparsable('nested too deeply');
  new Parser(src, cmds, depth).top();
}

// ---------------------------------------------------------------------------------------
// Phase 1: the parser.

interface PendingHeredoc {
  delim: string;
  quoted: boolean;
  stripTabs: boolean;
}

interface Piece {
  text: string;
  lit: string;
  literal: boolean;
  quoted: boolean;
}

class Parser {
  private i = 0;
  private nesting = 0;
  private readonly pending: PendingHeredoc[] = [];

  private readonly src: string;
  private readonly cmds: Slots;
  private readonly depth: number;

  constructor(src: string, cmds: Slots, depth: number) {
    this.src = src;
    this.cmds = cmds;
    this.depth = depth;
  }

  top(): void {
    this.list(false);
    if (this.pending.length > 0) throw new Unparsable(`unterminated here-doc ${this.pending[0]?.delim}`);
  }

  /** here-doc body mode: only expansions matter; quotes are plain characters. */
  hereBody(): void {
    const s = this.src;
    while (this.i < s.length) {
      const c = s[this.i];
      if (c === '\\') this.i += 2;
      else if (c === '$') this.dollar(true);
      else if (c === '`') this.backtick(false);
      else this.i++;
    }
  }

  private enter(): void {
    if (++this.nesting > MAX_NEST) throw new Unparsable('nested too deeply');
  }

  private at(k = 0): string | undefined {
    return this.src[this.i + k];
  }

  private blanks(): void {
    for (;;) {
      const c = this.at();
      if (c === ' ' || c === '\t') this.i++;
      else if (c === '\\' && this.at(1) === '\n') this.i += 2;
      else return;
    }
  }

  private comment(): void {
    while (this.i < this.src.length && this.at() !== '\n') this.i++;
  }

  /** A command list, up to end of input or (when `closed`) the matching `)`. */
  private list(closed: boolean): void {
    this.enter();
    for (;;) {
      this.blanks();
      const c = this.at();
      if (c === undefined) {
        if (closed) throw new Unparsable('unterminated ( or $(');
        break;
      }
      if (c === ')') {
        if (!closed) throw new Unparsable('unbalanced )');
        this.i++;
        break;
      }
      if (c === '\n') {
        this.i++;
        this.heredocs();
      } else if (c === '#') this.comment();
      else if ((c === ';' || c === '|' || c === '&') && !(c === '&' && this.at(1) === '>')) this.i++;
      else this.command();
    }
    this.nesting--;
  }

  /** One simple command (or a subshell / arithmetic command in its place). */
  private command(): void {
    const slot = this.cmds.length;
    this.cmds.push(null);
    const words: Word[] = [];
    for (;;) {
      this.blanks();
      const c = this.at();
      if (c === undefined || c === '\n' || c === ')') break;
      if (c === ';') {
        this.i++;
        break;
      }
      if (c === '|') {
        this.i += this.at(1) === '|' || this.at(1) === '&' ? 2 : 1;
        break;
      }
      if (c === '&' && this.at(1) !== '>') {
        this.i += this.at(1) === '&' ? 2 : 1;
        break;
      }
      if (c === '#') {
        this.comment();
        continue;
      }
      if (c === '(') {
        if (this.paren(words)) return; // a function definition: the name is not a command
        continue;
      }
      if ((c === '<' || c === '>' || c === '&') && this.at(1) !== '(') {
        this.redirect();
        continue;
      }
      const w = this.word();
      if (w === null) throw new Unparsable(`unexpected ${JSON.stringify(c)}`);
      if (this.isFd(w)) this.redirect();
      else words.push(w);
    }
    if (words.length > 0) this.cmds[slot] = { words, depth: this.depth };
  }

  /** `(` inside a command: subshell, `((` arithmetic, or `name ()`. True for a function. */
  private paren(words: Word[]): boolean {
    const atStart = words.every((w) => !w.quoted && PAREN_PREFIX.has(w.text));
    const forArith = words.length === 1 && !words[0]?.quoted && words[0]?.text === 'for' && this.at(1) === '(';
    if (atStart || forArith) {
      if (this.at(1) === '(') {
        this.i += 2;
        this.arith('))');
      } else {
        this.i++;
        this.list(true);
      }
      return false;
    }
    if (isFunctionName(words)) {
      let j = this.i + 1;
      while (this.src[j] === ' ' || this.src[j] === '\t') j++;
      if (this.src[j] === ')') {
        this.i = j + 1;
        return true;
      }
    }
    throw new Unparsable('unexpected ( inside a command');
  }

  private isFd(w: Word): boolean {
    const c = this.at();
    if ((c !== '<' && c !== '>') || this.at(1) === '(') return false;
    return /^\d+$/.test(w.raw) || /^\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(w.raw);
  }

  private redirect(): void {
    const op = REDIRECTS.find((o) => this.src.startsWith(o, this.i));
    if (op === undefined) throw new Unparsable('bad redirection');
    this.i += op.length;
    this.blanks();
    const target = this.word();
    if (target === null) throw new Unparsable(`missing word after ${op}`);
    if (op === '<<' || op === '<<-') {
      this.pending.push({ delim: target.text, quoted: target.quoted, stripTabs: op === '<<-' });
    }
  }

  /** Read every pending here-doc body; the cursor is at the start of a line. */
  private heredocs(): void {
    for (const h of this.pending.splice(0)) {
      const lines: string[] = [];
      for (;;) {
        if (this.i >= this.src.length) throw new Unparsable(`unterminated here-doc ${h.delim}`);
        const nl = this.src.indexOf('\n', this.i);
        const end = nl < 0 ? this.src.length : nl;
        let line = this.src.slice(this.i, end);
        this.i = nl < 0 ? end : end + 1;
        if (h.stripTabs) line = line.replace(/^\t+/, '');
        // Unquoted, a line ending in an odd run of backslashes joins the next one before
        // the delimiter is compared; not modelled, so refused.
        if (!h.quoted && /(^|[^\\])(\\\\)*\\$/.test(line)) throw new Unparsable('here-doc line continuation');
        if (line === h.delim) break;
        lines.push(line);
      }
      if (!h.quoted) {
        if (this.depth + 1 > MAX_DEPTH) throw new Unparsable('nested too deeply');
        new Parser(lines.join('\n'), this.cmds, this.depth + 1).hereBody();
      }
    }
  }

  /** One word, or null when the cursor is at a metacharacter. */
  private word(): Word | null {
    const start = this.i;
    const w: Word = { text: '', raw: '', literal: true, split: false, quoted: false, lit: '' };
    let brace = false;
    for (;;) {
      const c = this.at();
      if (c === undefined) break;
      if (c === '\\') {
        const n = this.at(1);
        this.i += 2;
        if (n === '\n') continue;
        w.text += n ?? '\\';
        w.lit += n ?? '\\';
        w.quoted = true;
      } else if (c === "'") {
        const q = this.single();
        w.text += q;
        w.lit += q;
        w.quoted = true;
      } else if (c === '"') {
        this.addPiece(w, this.double(), false);
      } else if (c === '$') {
        this.addPiece(w, this.dollar(false), true);
      } else if (c === '`') {
        this.addPiece(w, { text: this.backtick(false), lit: '', literal: false, quoted: false }, true);
      } else if ((c === '<' || c === '>') && this.at(1) === '(') {
        this.addPiece(w, { text: this.nested(2), lit: '', literal: false, quoted: false }, false);
      } else if (META.has(c)) {
        break;
      } else {
        if (c === '*' || c === '?' || c === '[') w.split = true;
        if (c === '{') brace = true;
        else if (c === '}' && brace) w.split = true;
        w.text += c;
        w.lit += c;
        this.i++;
      }
    }
    if (this.i === start) return null;
    w.raw = this.src.slice(start, this.i);
    // Builtins that take a variable name or an arithmetic expression (test -v, [ -v,
    // printf -v, read, let, declare, [[ -eq ]]) evaluate a subscript held in the value,
    // and a $(...) or backtick in that subscript runs.
    if (/\[[\s\S]*(\$\(|`)/.test(w.lit)) throw new Unparsable(`${w.raw}: a subscript holding a command substitution`);
    return w;
  }

  private addPiece(w: Word, p: Piece, unquoted: boolean): void {
    w.text += p.text;
    w.lit += p.lit;
    if (p.quoted) w.quoted = true;
    if (!p.literal) {
      w.literal = false;
      if (unquoted && !p.quoted) w.split = true;
    }
  }

  private single(): string {
    const end = this.src.indexOf("'", this.i + 1);
    if (end < 0) throw new Unparsable('unterminated single quote');
    const text = this.src.slice(this.i + 1, end);
    this.i = end + 1;
    return text;
  }

  private double(): Piece {
    this.i++;
    const p: Piece = { text: '', lit: '', literal: true, quoted: true };
    for (;;) {
      const c = this.at();
      if (c === undefined) throw new Unparsable('unterminated double quote');
      if (c === '"') {
        this.i++;
        return p;
      }
      if (c === '\\') {
        const n = this.at(1);
        if (n === '$' || n === '`' || n === '"' || n === '\\') {
          p.text += n;
          p.lit += n;
          this.i += 2;
        } else if (n === '\n') this.i += 2;
        else {
          p.text += '\\';
          p.lit += '\\';
          this.i++;
        }
      } else if (c === '$') {
        const d = this.dollar(true);
        p.text += d.text;
        p.lit += d.lit;
        if (!d.literal) p.literal = false;
      } else if (c === '`') {
        p.text += this.backtick(true);
        p.literal = false;
      } else {
        p.text += c;
        p.lit += c;
        this.i++;
      }
    }
  }

  /** Anything starting with `$`. In double quotes and here-docs, $'..' and $".." are not quotes. */
  private dollar(inDouble: boolean): Piece {
    const start = this.i;
    const n = this.at(1);
    const raw = (): Piece => ({ text: this.src.slice(start, this.i), lit: '', literal: false, quoted: false });
    if (!inDouble && n === "'") return this.ansiC();
    if (!inDouble && n === '"') {
      this.i++;
      return this.double();
    }
    if (n === '(' && this.at(2) === '(') {
      this.i += 3;
      this.arith('))');
      return raw();
    }
    if (n === '(') {
      this.nested(2);
      return raw();
    }
    if (n === '[') {
      this.i += 2;
      this.arith(']');
      return raw();
    }
    if (n === '{') {
      this.param(inDouble);
      return raw();
    }
    if (n !== undefined && /[A-Za-z_]/.test(n)) {
      this.i += 2;
      while (/[A-Za-z0-9_]/.test(this.at() ?? '')) this.i++;
      return raw();
    }
    if (n !== undefined && /[0-9@*#?$!-]/.test(n)) {
      this.i += 2;
      return raw();
    }
    this.i++;
    return { text: '$', lit: '$', literal: true, quoted: false };
  }

  /** `$(` `<(` `>(`: a command list up to the matching `)`. Returns the source text. */
  private nested(open: number): string {
    const start = this.i;
    this.i += open;
    this.list(true);
    return this.src.slice(start, this.i);
  }

  /** `${...}`: nested expansions are parsed; `@P` makes the command unparsable. */
  private param(inDouble: boolean): void {
    this.enter();
    this.i += 2;
    const start = this.i;
    for (;;) {
      const c = this.at();
      if (c === undefined) throw new Unparsable('unterminated ${');
      if (c === '}') {
        const body = this.src.slice(start, this.i);
        this.i++;
        if (body.endsWith('@P')) throw new Unparsable('${...@P} runs prompt expansion');
        this.nesting--;
        return;
      }
      if (c === '\\') this.i += 2;
      else if (c === "'" && !inDouble) this.single();
      else if (c === '"') this.double();
      else if (c === '`') this.backtick(inDouble);
      else if (c === '$') this.dollar(inDouble);
      else this.i++;
    }
  }

  /** Arithmetic up to `))` or `]`: not a command, but substitutions inside it run. */
  private arith(close: '))' | ']'): void {
    this.enter();
    let depth = 0;
    const [open, shut] = close === '))' ? ['(', ')'] : ['[', ']'];
    for (;;) {
      const c = this.at();
      if (c === undefined) throw new Unparsable('unterminated arithmetic');
      if (c === '\\') this.i += 2;
      else if (c === "'") this.single();
      else if (c === '"') this.double();
      else if (c === '`') this.backtick(false);
      else if (c === '$') this.dollar(true);
      else if (c === open) {
        depth++;
        this.i++;
      } else if (c === shut && depth > 0) {
        depth--;
        this.i++;
      } else if (c === shut) {
        if (close === ']') this.i++;
        else if (this.at(1) === ')') this.i += 2;
        else throw new Unparsable('ambiguous (( or $(( (a subshell?)');
        this.nesting--;
        return;
      } else this.i++;
    }
  }

  /** `` `...` ``: un-escape the body, then parse it as a source of its own. */
  private backtick(inDouble: boolean): string {
    const start = this.i;
    this.i++;
    let body = '';
    for (;;) {
      const c = this.at();
      if (c === undefined) throw new Unparsable('unterminated backtick');
      if (c === '`') {
        this.i++;
        break;
      }
      const n = this.at(1);
      if (c === '\\' && (n === '`' || n === '$' || n === '\\' || (inDouble && n === '"'))) {
        body += n;
        this.i += 2;
      } else {
        body += c;
        this.i++;
      }
    }
    parseInto(body, this.cmds, this.depth + 1);
    return this.src.slice(start, this.i);
  }

  /** `$'...'` with C escapes. */
  private ansiC(): Piece {
    this.i += 2;
    let text = '';
    for (;;) {
      const c = this.at();
      if (c === undefined) throw new Unparsable("unterminated $'");
      if (c === "'") {
        this.i++;
        return { text, lit: text, literal: true, quoted: true };
      }
      if (c === '\\') {
        const ch = this.cEscape();
        // bash ends the word at a NUL; the text here would not.
        if (ch.includes('\0')) throw new Unparsable("$'...' holds a NUL");
        text += ch;
      } else {
        text += c;
        this.i++;
      }
    }
  }

  private cEscape(): string {
    const n = this.at(1);
    if (n === undefined) throw new Unparsable("unterminated $'");
    this.i += 2;
    const simple = C_ESCAPES[n];
    if (simple !== undefined) return simple;
    if (/[0-7]/.test(n)) return String.fromCharCode(parseInt(n + this.take(/[0-7]/, 2), 8));
    const hexLen = n === 'x' ? 2 : n === 'u' ? 4 : n === 'U' ? 8 : 0;
    if (hexLen > 0) {
      const hex = this.take(/[0-9A-Fa-f]/, hexLen);
      if (hex === '') return `\\${n}`;
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff) throw new Unparsable(`$'\\${n}${hex}' is beyond U+10FFFF`);
      return String.fromCodePoint(cp);
    }
    if (n === 'c') {
      const ch = this.at();
      if (ch === undefined) throw new Unparsable("unterminated $'");
      this.i++;
      return String.fromCharCode(ch.charCodeAt(0) & 0x1f);
    }
    return `\\${n}`;
  }

  private take(re: RegExp, max: number): string {
    let out = '';
    while (out.length < max && re.test(this.at() ?? '')) out += this.src[this.i++];
    return out;
  }
}

const C_ESCAPES: Record<string, string> = {
  a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
  '\\': '\\', "'": "'", '"': '"', '?': '?',
};

/** Words after which `(` opens a subshell or `((` an arithmetic command. */
const PAREN_PREFIX = new Set(['!', '{', 'if', 'then', 'elif', 'else', 'do', 'while', 'until', 'time']);

function isFunctionName(words: Word[]): boolean {
  const name = words.length === 1 ? words[0] : words.length === 2 && words[0]?.text === 'function' ? words[1] : undefined;
  return name !== undefined && name.literal && !name.quoted && !name.split;
}

// ---------------------------------------------------------------------------------------
// Phase 2: a raw command to a segment.

const OPENERS = new Set(['!', '{', 'if', 'then', 'elif', 'else', 'do', 'while', 'until']);
const CLOSERS = new Set(['}', 'fi', 'done', 'esac']);
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'mksh', 'ash']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;

/** argv, [] for assignments only, or null when the command is no segment at all. */
function finish(cmd: RawCmd, cmds: Slots): string[] | null {
  const words = stripReserved(cmd.words);
  if (words === null) return null;
  let k = 0;
  while (k < words.length && ASSIGNMENT.test(words[k]?.raw ?? '')) k++;
  if (k === words.length) return [];
  const argv = stripWrappers(words.slice(k));
  recurse(argv, cmds, cmd.depth);
  return argv.map((w) => w.text);
}

function stripReserved(words: Word[]): Word[] | null {
  if (words.every((w) => !w.quoted && CLOSERS.has(w.text))) return null;
  let k = 0;
  for (;;) {
    const w = words[k];
    if (w === undefined || w.quoted) break;
    if (w.text === 'case') throw new Unparsable('case statements are not parsed');
    if (OPENERS.has(w.text)) k++;
    else if (w.text === 'function') k += 2;
    else if (w.text === 'time') k = afterTime(words, k + 1);
    else break;
  }
  return k >= words.length ? null : words.slice(k);
}

/** The `time` keyword (unquoted) times a pipeline: skip its `-p` and `--`. */
function afterTime(words: Word[], k: number): number {
  const is = (j: number, t: string): boolean => words[j]?.quoted === false && words[j]?.text === t;
  if (is(k, '-p')) k++;
  if (is(k, '--')) k++;
  return k;
}

/** A word the stripper consumes must stand for exactly itself. */
function guard(w: Word | undefined, what: string): void {
  if (w !== undefined && w.split) throw new Unparsable(`${what}: ${w.raw} may expand to several words`);
}

function stripWrappers(words: Word[]): Word[] {
  let argv = words;
  for (;;) {
    const next = unwrap(argv);
    if (next === null) return argv;
    argv = next;
  }
}

interface OptSpec {
  flags?: string; // short options without an argument
  args?: string; // short options with an argument (attached or next word)
  long?: string[];
  longArgs?: string[];
  numeric?: boolean; // `-10` (nice)
  nonExec?: string; // short options that make the wrapper run nothing (command -v)
  positionals?: number; // words after the options (timeout's duration)
}

const WRAPPERS: Record<string, OptSpec> = {
  command: { flags: 'p', nonExec: 'vV' },
  exec: { flags: 'cl', args: 'a' },
  builtin: {},
  nohup: {},
  time: { flags: 'p' },
  nice: { args: 'n', longArgs: ['adjustment'], numeric: true },
  timeout: {
    flags: 'v', args: 'sk', long: ['preserve-status', 'foreground', 'verbose'],
    longArgs: ['signal', 'kill-after'], positionals: 1,
  },
  setsid: { flags: 'fwc', long: ['fork', 'wait', 'ctty'] },
  stdbuf: { args: 'ioe', longArgs: ['input', 'output', 'error'] },
};
/** Wrappers that are programs on disk and may be written with their path. */
const ON_DISK = new Set(['env', 'nohup', 'time', 'nice', 'timeout', 'setsid', 'stdbuf']);

function wrapperName(w: Word): string | null {
  if (!w.literal || w.split) return null;
  const m = /^(?:\/usr)?\/bin\/([^/]+)$/.exec(w.text);
  if (m) return m[1] !== undefined && ON_DISK.has(m[1]) ? m[1] : null;
  return w.text === 'env' || Object.hasOwn(WRAPPERS, w.text) ? w.text : null;
}

/** The argv after one wrapper, or null when argv[0] is no wrapper or wraps nothing. */
function unwrap(argv: Word[]): Word[] | null {
  const first = argv[0];
  const name = first === undefined ? null : wrapperName(first);
  if (name === null) return null;
  if (name === 'env') return unwrapEnv(argv);
  const spec = WRAPPERS[name];
  if (spec === undefined) return null;
  const j = skipOptions(name, argv, spec);
  return j === null || j >= argv.length ? null : argv.slice(j);
}

/** Index of the first word after the wrapper's options, or null when it runs nothing. */
function skipOptions(name: string, argv: Word[], spec: OptSpec): number | null {
  let j = 1;
  while (j < argv.length) {
    const w = argv[j] as Word;
    const t = w.text;
    if (!t.startsWith('-') || t === '-') break;
    guard(w, name);
    j++;
    if (t === '--') break;
    if (spec.numeric && /^-\d+$/.test(t)) continue;
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const opt = t.slice(2, eq < 0 ? undefined : eq);
      if (eq < 0 && spec.long?.includes(opt)) continue;
      if (spec.longArgs?.includes(opt)) {
        if (eq < 0) guard(argv[j++], name);
        continue;
      }
      throw new Unparsable(`${name}: unknown option ${t}`);
    }
    for (let k = 1; k < t.length; k++) {
      const ch = t[k] as string;
      if (spec.nonExec?.includes(ch)) return null;
      if (spec.flags?.includes(ch)) continue;
      if (spec.args?.includes(ch)) {
        if (k === t.length - 1) guard(argv[j++], name);
        break;
      }
      throw new Unparsable(`${name}: unknown option ${t}`);
    }
  }
  for (let p = 0; p < (spec.positionals ?? 0) && j < argv.length; p++) guard(argv[j++], name);
  return j;
}

const ENV_FLAGS = 'i0v';
const ENV_LONG = ['ignore-environment', 'null', 'debug', 'list-signal-handling', 'ignore-signal', 'default-signal', 'block-signal'];
const ENV_LONG_ARGS = ['unset', 'chdir'];

/** GNU env: options (with -S splitting its string into words), assignments, command. */
function unwrapEnv(argv: Word[]): Word[] | null {
  let a = argv.slice(1);
  let j = 0;
  options: while (j < a.length) {
    const w = a[j] as Word;
    const t = w.text;
    if (t !== '-' && !t.startsWith('-')) break;
    guard(w, 'env');
    j++;
    if (t === '--') break;
    if (t === '-') continue;
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const opt = t.slice(2, eq < 0 ? undefined : eq);
      const signal = opt.endsWith('-signal');
      if (ENV_LONG.includes(opt) && (eq < 0 || signal)) continue;
      if (ENV_LONG_ARGS.includes(opt)) {
        if (eq < 0) guard(a[j++], 'env');
        continue;
      }
      if (opt === 'split-string') {
        const value = eq < 0 ? a[j++] : w;
        a = [...splitString(value, eq < 0 ? undefined : t.slice(eq + 1)), ...a.slice(j)];
        j = 0;
        continue;
      }
      throw new Unparsable(`env: unknown option ${t}`);
    }
    for (let k = 1; k < t.length; k++) {
      const ch = t[k] as string;
      if (ENV_FLAGS.includes(ch)) continue;
      if (ch === 'u' || ch === 'C') {
        if (k === t.length - 1) guard(a[j++], 'env');
        continue options;
      }
      if (ch === 'S') {
        const attached = k < t.length - 1 ? t.slice(k + 1) : undefined;
        const value = attached === undefined ? a[j++] : w;
        a = [...splitString(value, attached), ...a.slice(j)];
        j = 0;
        continue options;
      }
      throw new Unparsable(`env: unknown option ${t}`);
    }
  }
  while (j < a.length && (a[j] as Word).text.includes('=')) guard(a[j++], 'env');
  return j < a.length ? a.slice(j) : null;
}

/** env -S's string as words: it must be literal and read as one simple command. */
function splitString(w: Word | undefined, attached: string | undefined): Word[] {
  if (w === undefined) return [];
  if (!w.literal || w.split) throw new Unparsable('env -S: the string is not literal');
  const cmds: Slots = [];
  parseInto(attached ?? w.text, cmds, MAX_DEPTH);
  if (cmds.length === 0) return [];
  const only = cmds[0];
  if (cmds.length !== 1 || !only) throw new Unparsable('env -S: the string is not one simple command');
  return only.words;
}

/** sh -c and eval: parse a literal script into further raw commands. */
function recurse(argv: Word[], cmds: Slots, depth: number): void {
  const p = argv[0];
  if (p === undefined || !p.literal || p.split) return;
  const base = p.text.slice(p.text.lastIndexOf('/') + 1);
  if (base === 'busybox') recurse(argv.slice(1), cmds, depth); // busybox sh -c ...
  else if (SHELLS.has(base)) {
    const script = shellScript(argv);
    if (script !== null) parseInto(script, cmds, depth + 1);
  } else if (p.text === 'eval') {
    const args = argv.slice(1);
    if (args[0]?.text === '--') args.shift();
    for (const a of args) {
      if (!a.literal || a.split) throw new Unparsable(`eval: ${a.raw} is not literal`);
    }
    parseInto(args.map((a) => a.text).join(' '), cmds, depth + 1);
  }
}

/** The script of `sh [options] -c script [arg0 args]`, or null when there is no -c. */
function shellScript(argv: Word[]): string | null {
  let c = false;
  let j = 1;
  while (j < argv.length) {
    const w = argv[j] as Word;
    const t = w.text;
    guard(w, 'shell');
    if (t === '-' || t === '--') {
      j++;
      break;
    }
    if (!/^[-+]./.test(t)) break;
    j++;
    if (t.startsWith('--')) {
      if (t === '--rcfile' || t === '--init-file') j++;
      continue;
    }
    for (const ch of t.slice(1)) {
      if (ch === 'c' && t[0] === '-') c = true;
      else if (ch === 'o' || ch === 'O') j++;
    }
  }
  if (!c) return null;
  const script = argv[j];
  if (script === undefined) return null;
  if (!script.literal || script.split) throw new Unparsable(`${argv[0]?.text} -c: the script is not literal`);
  return script.text;
}
