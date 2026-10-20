// scheduler types: the planner's input and decision (STEP-2-PLAN §2.7, sub-item 8a). The fields §2.7 does not
// sketch (`since`, `lastActive`, `turn`, `maxTotal`, `loadMs`, `p95RequestMs`, WaitMessage's `kind` and a
// nullable `by`) are pinned in the header of test/scheduler/helpers.ts.

import type { Wanted } from 'external-subagents/core';
import type { PolicyConfig } from '../config/types.ts';
import type { AccountName, TaskId, WaitClass } from '../domain.ts';
import type { ModelView } from '../router/discovery.ts';

/** One ready local (ESA) task. */
export interface ReadyItem {
  task: TaskId; root: TaskId; model: string; account: AccountName; priority: number;
  since: number; // when it became ready (epoch ms)
}

/** One attempt fleetd holds a handle for. */
export interface RunningItem {
  attempt: number; task: TaskId; root: TaskId; model: string; account: AccountName; priority: number;
  state: 'running' | 'waiting' | 'held' | 'parked'; // AttemptHandle.state() less 'ended'
  since: number; // held: when the hold took; else when it last started
  lastActive: number; // its conversation's last model request
}

/** Which wait class has the GPU under contention, and since when (P9). */
export type Turn = { cls: WaitClass; since: number } | null;

export interface SchedInput {
  now: number;
  ready: ReadyItem[];
  running: RunningItem[];
  models: ModelView[];
  wanted: Record<string, Wanted[]>;
  leaseHeldSince: Record<string, number | null>;
  paused: boolean;
  down: Set<string>;
  policy: PolicyConfig;
  accounts: Record<AccountName, WaitClass>;
  turn: Turn; // the previous Decision's turn (null at start)
  maxTotal: Record<string, number>; // endpoints.json max_total; absent = no cap
  loadMs: Record<string, number>; // load_ms_ewma per model; absent = 0
  p95RequestMs: number; // p95 request duration (G58)
}

export interface WaitMessage {
  account: AccountName; root: TaskId; // the recipient and its pipeline
  by: number | null; // null: no bound (P12)
  holder: AccountName | 'other'; // whose work has the GPU after this plan
  kind: 'held' | 'starting' | 'yield';
}

export interface Decision {
  launch: TaskId[];
  hold: { attempt: number; keepLease: boolean }[];
  release: number[];
  waitMessages: WaitMessage[];
  turn: Turn; // 8b feeds it back as the next input's turn
}
