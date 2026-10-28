// One backend interface for both engines (STEP-2-PLAN §1 "One backend interface", §2.1). EsaBackend (1c)
// and ScriptedBackend (9b, dev only) implement it; ClaudeBackend (item 4) later. The scheduler, loop detection, active
// time and the recorder read one WorkerEvent stream, so a new backend adds a producer, not consumers.

import type { AgentType } from '../config/types.ts';
import type { AccountName } from '../domain.ts';
import type { TaskRow } from '../store/tasks.ts';

export interface LaunchSpec {
  task: TaskRow; attemptId: number; attemptN: number; type: AgentType; account: AccountName;
  worktree: string; gitDir: string; artifactDir: string; exchangeDir: string;
  firstTurn: string;                 // 7a's manifest text (task, inputs' citations, handoff), never content
  handoff?: string;                  // X10 replacement
  replacement: boolean;
  /** G311: 7a's namedPaths(card), the worktree-relative paths the card names, for the evaluator's ctx.task. */
  namedPaths?: string[];
}

export interface AttemptHandle {
  readonly attemptId: number; readonly jobId?: string;
  hold(o: { keepLease: boolean }): Promise<void>; release(): Promise<void>;
  stop(o: { handoff: 'model' | 'file' }): Promise<{ handoff?: string }>;   // X9
  reply(text: string): Promise<void>;                                     // an answer, or a resync report
  cancel(): Promise<void>;
  state(): 'running' | 'held' | 'waiting' | 'parked' | 'ended';
}

export interface AgentBackend {
  readonly kind: 'esa' | 'claude' | 'scripted';
  launch(spec: LaunchSpec): Promise<AttemptHandle>;
  live(): AttemptHandle[];
}

export type WorkerEvent = { attemptId: number; session: number; at: number } & (
  | { type: 'call'; tool: string; callId: string; input: unknown }
  | { type: 'result'; tool: string; callId: string; isError: boolean; durationMs?: number }
  | { type: 'text' | 'thinking'; delta: string }
  | { type: 'request'; purpose: 'worker' | 'summarize' | 'rewrite'; ms: number; usage?: unknown; conversationId?: string }
  | { type: 'session'; phase: 'start' | 'end'; conversationId?: string; how?: string }
  | { type: 'hold' | 'held' | 'released' }
  | { type: 'lease'; phase: 'waiting' | 'granted' | 'lost'; facts?: unknown }
  | { type: 'parked' | 'unparked'; callId: string }
  | { type: 'spilled'; path: string; lines: number });
