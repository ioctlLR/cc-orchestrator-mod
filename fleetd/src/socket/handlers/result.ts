// result (STEP-2-PLAN §3 8c, G57; DESIGN §10 fleet_result). Rules: describe('result (result.ts)') in
// test/socket/handlers-step2.test.ts, whose header pins the reply's shape (G340). In short:
//
// - For the attachment's account when it is the pipeline's account or the engineer (as retry); unknown
//   task 404 before the account check; a closed pipeline's tasks are answered too.
// - G140: the top level holds fleetd's own values only (the task's ids, node, template and state, the
//   pipeline's row, the latest attempt's outcome, a root's nodes). Everything an agent wrote (the handoff
//   and its summary, state reasons in the history and state_reason, tool inputs, artifact names) sits under
//   `data`, which the mod fences. The task's notes are not answered.
// - A named artifact is the file at the index row's path, read only when its real path is inside
//   <tasks>/<task>/ and it is a regular file, opened O_NOFOLLOW | O_NONBLOCK (a FIFO never blocks), and
//   never read past 64 KiB (G341). Refusals name neither the path nor the artifact.

import { closeSync, constants, fstatSync, openSync, readlinkSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, normalize, sep } from 'node:path';
import { z } from 'zod';

import type { FleetConfig } from '../../config/types.ts';
import type { Paths } from '../../daemon/paths.ts';
import type { TaskEvent, TaskRow } from '../../store/tasks.ts';
import type { ArtifactRow } from '../../store/artifacts.ts';
import type { AttemptRow } from '../../store/attempts.ts';
import type { Store } from '../../store/store.ts';
import { CallError, type CallSpec } from '../protocol.ts';
import { attachmentAccount, assertPipelineOrEngineer, idSchema, notFound, strict, taskAndPipeline } from './common.ts';

/** How much of a named artifact is answered (G57). */
export const ARTIFACT_READ_BYTES = 64 * 1024;
/** How many tool calls are answered, the latest over every attempt (G57). */
export const RESULT_TOOL_CALLS = 20;
/** A tool call's input past this many bytes of JSON is answered cut, with input_truncated (G345). */
export const TOOL_INPUT_BYTES = 4 * 1024;

const schema = strict({
  task: idSchema,
  artifact: z.string().min(1).max(4096).optional(),
});

type Req = z.infer<typeof schema>;

export interface ResultDeps { store: Store; config: () => FleetConfig; paths: Pick<Paths, 'tasks'> }

interface ToolCallOut {
  attempt: number; seq: number; tool: string;
  /** The input as stored, or past TOOL_INPUT_BYTES its JSON text cut to a whole character. */
  input: unknown; input_truncated: boolean; verdict: string; reason: string | null; rule: string | null;
  is_error: boolean; started_at: number; ended_at: number | null;
}

interface ArtifactOut { name: string; bytes: number; truncated: boolean; text: string }

export interface ResultRes {
  task: Pick<TaskRow, 'id' | 'root' | 'node' | 'template' | 'state'>;
  pipeline: Record<string, unknown>;
  outcome: string | null;
  nodes?: { id: number; node: string; state: string }[];
  data: {
    summary: unknown; handoff: unknown; state_reason: string | null; history: TaskEvent[];
    tool_calls: ToolCallOut[]; artifacts: Omit<ArtifactRow, 'id' | 'task'>[]; artifact?: ArtifactOut;
    /** Every attempt's ending, oldest first; `error` is what failed it when fleetd did (a launch that threw). */
    attempts: { n: number; state: string; outcome: string | null; failure: unknown; error_class: string | null; error: string | null }[];
  };
}

export function resultCall(deps: ResultDeps): CallSpec<Req, ResultRes> {
  return {
    name: 'result',
    acting: false,
    schema,
    handler: (req, ctx) => {
      const account = attachmentAccount(ctx);
      const { task, pipeline } = taskAndPipeline(deps.store, req.task);
      assertPipelineOrEngineer(deps.config(), pipeline, account);

      const attempts = deps.store.attempts.byTask(task.id);
      const handoff = task.handoff ?? null;
      const summary = handoff !== null && typeof handoff === 'object' && !Array.isArray(handoff)
        ? (handoff as Record<string, unknown>).summary ?? null : null;
      const data: ResultRes['data'] = {
        summary,
        handoff,
        state_reason: task.state_reason,
        history: deps.store.tasks.events(task.id),
        tool_calls: latestToolCalls(deps.store, attempts),
        attempts: attempts.map((a) => ({ n: a.n, state: a.state, outcome: a.outcome, failure: a.failure, error_class: a.error_class, error: a.error })),
        artifacts: deps.store.artifacts.forTask(task.id).map((a) => ({
          name: a.name, kind: a.kind, bytes: a.bytes, path: a.path, sha256: a.sha256, created_at: a.created_at,
        })),
      };
      if (req.artifact !== undefined) data.artifact = readArtifact(deps, task.id, req.artifact);

      const res: ResultRes = {
        task: { id: task.id, root: task.root, node: task.node, template: task.template, state: task.state },
        pipeline: {
          root: pipeline.root, template: pipeline.template, state: pipeline.state, account: pipeline.account,
          parent_task: pipeline.parent_task, rounds: pipeline.rounds, round_limits: pipeline.round_limits,
          waiting_reapproval: pipeline.waiting_reapproval, stale_marked_at: pipeline.stale_marked_at,
          created_at: pipeline.created_at, closed_at: pipeline.closed_at,
        },
        outcome: attempts.at(-1)?.outcome ?? null,
        data,
      };
      if (task.id === task.root) {
        res.nodes = deps.store.tasks.byRoot(task.root)
          .filter((t) => t.id !== task.root)
          .map((t) => ({ id: t.id, node: t.node, state: t.state }));
      }
      return res;
    },
  };
}

/** The last RESULT_TOOL_CALLS tool calls over the attempts (ordered by n), oldest first; no results. */
function latestToolCalls(store: Store, attempts: AttemptRow[]): ToolCallOut[] {
  const out: ToolCallOut[][] = [];
  let count = 0;
  for (let i = attempts.length - 1; i >= 0 && count < RESULT_TOOL_CALLS; i--) {
    const a = attempts[i]!;
    const calls = store.attempts.toolCallsLatest(a.id, RESULT_TOOL_CALLS - count).map((c) => ({
      attempt: a.n, seq: c.seq, tool: c.tool, ...cappedInput(c.input), verdict: c.verdict, reason: c.reason, rule: c.rule,
      is_error: c.is_error, started_at: c.started_at, ended_at: c.ended_at,
    }));
    count += calls.length;
    out.unshift(calls);
  }
  return out.flat();
}

/** An input whose JSON is over TOOL_INPUT_BYTES: its JSON text, cut to a whole character, as a string. */
function cappedInput(input: unknown): { input: unknown; input_truncated: boolean } {
  const json = Buffer.from(JSON.stringify(input) ?? 'null', 'utf8');
  if (json.length <= TOOL_INPUT_BYTES) return { input, input_truncated: false };
  return { input: wholeChars(json.subarray(0, TOOL_INPUT_BYTES)), input_truncated: true };
}

/** UTF-8 text of `b`, a cut prefix: a multibyte sequence the cut split is dropped, not shown as U+FFFD. */
function wholeChars(b: Buffer): string {
  let end = b.length;
  let i = end - 1;
  // Back over continuation bytes (10xxxxxx) to the last lead byte; drop it when its sequence is incomplete.
  while (i >= 0 && i > end - 4 && (b[i]! & 0xc0) === 0x80) i--;
  if (i >= 0) {
    const lead = b[i]!;
    const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    if (end - i < need) end = i;
  }
  return b.subarray(0, end).toString('utf8');
}

const unreadable = (): CallError => new CallError('conflict', 'artifact: not a regular file in the task\'s directory');

/** True when `p` is `base` or under it (a segment boundary, so <t>0/ is not under <t>/). */
const inside = (p: string, base: string): boolean => p === base || p.startsWith(base + sep);

function errno(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * The named artifact's file: the index row's path, checked lexically and by realpath to lie inside
 * <tasks>/<task>/, opened O_NOFOLLOW | O_NONBLOCK, the opened file checked again through /proc (so a
 * component swapped meanwhile cannot lead out), fstat a regular file; its first ARTIFACT_READ_BYTES read.
 */
function readArtifact(deps: ResultDeps, task: number, name: string): ArtifactOut {
  const { buf, size } = readArtifactBytes(deps, task, name, ARTIFACT_READ_BYTES);
  const truncated = size > ARTIFACT_READ_BYTES;
  const text = truncated ? wholeChars(buf) : buf.toString('utf8');
  return { name, bytes: size, truncated, text };
}

/** The named artifact's first `max` bytes (all of it when smaller) and its size, through openArtifact's checks. */
export function readArtifactBytes(deps: Pick<ResultDeps, 'store' | 'paths'>, task: number, name: string, max: number): { buf: Buffer; size: number } {
  const { fd, size } = openArtifact(deps, task, name);
  try {
    const want = Math.min(size, max);
    const buf = Buffer.alloc(want);
    let n = 0;
    while (n < want) {
      const r = readSync(fd, buf, n, want - n, n);
      if (r === 0) break;
      n += r;
    }
    return { buf: buf.subarray(0, n), size };
  } finally {
    closeSync(fd);
  }
}

/** The artifact's file opened for reading (the caller closes it), with its size. */
function openArtifact(deps: Pick<ResultDeps, 'store' | 'paths'>, task: number, name: string): { fd: number; size: number } {
  const row = deps.store.artifacts.get(task, name);
  if (row === undefined) throw notFound('artifact');
  if (!isAbsolute(row.path)) throw unreadable();
  let base: string;
  try {
    base = join(realpathSync(deps.paths.tasks), String(task));
  } catch (e) {
    if (errno(e) === 'ENOENT') throw notFound('artifact file');
    throw e;
  }
  const lexical = normalize(row.path);
  if (!inside(lexical, join(normalize(deps.paths.tasks), String(task))) && !inside(lexical, base)) throw unreadable();
  let real: string;
  try {
    real = realpathSync(lexical);
  } catch (e) {
    if (errno(e) === 'ENOENT' || errno(e) === 'ENOTDIR') throw notFound('artifact file');
    throw unreadable();
  }
  if (!inside(real, base) || real === base) throw unreadable();
  let fd: number;
  try {
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if (errno(e) === 'ENOENT') throw notFound('artifact file');
    throw unreadable();
  }
  try {
    let opened: string;
    try {
      opened = readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
      throw unreadable();
    }
    if (!inside(opened, base) || opened === base) throw unreadable();
    const st = fstatSync(fd);
    if (!st.isFile()) throw unreadable();
    return { fd, size: st.size };
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}
