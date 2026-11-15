// Shared enums and ids (STEP-1-PLAN.md §2.1). Section numbers are DESIGN.md's.

export const TASK_STATES = ['queued', 'ready', 'assigned', 'running', 'done', 'failed', 'dep-failed',
	'needs-input', 'needs-approval', 'escalated', 'cancelled'] as const;          // §4 States
export type TaskState = typeof TASK_STATES[number];
export const TERMINAL: ReadonlySet<TaskState> = new Set<TaskState>(['done', 'failed', 'cancelled']);
export const PARKED: ReadonlySet<TaskState> = new Set<TaskState>(['needs-input', 'needs-approval']);   // §0 park
export type Fn = 'produce' | 'check' | 'revise' | 'act' | 'spawn' | 'join';               // §4 Templates
export type Performer =
	| { kind: 'agent'; type: string } | { kind: 'judge' } | { kind: 'script'; name: string }
	| { kind: 'user' } | { kind: 'external'; name: string };
export type Outcome = 'done' | 'blocked' | 'gave-up' | 'returned';                         // §4 Outcomes, X6; returned: D-P7
export type Decision = 'accept' | 'send-back' | 'spec-revision' | 'escalate' | 'dismiss-defects'; // §10 fleet_verdict (G81: dismiss-defects)
export type RoundName = 'test' | 'review' | 'qa';                                         // §4 Record
export type WaitClass = 'patient' | 'urgent';
export type Rung = 'fleetd' | 'judge' | 'fable' | 'user';                                 // §4 Escalation
export type AttemptFailure = 'gave-up' | 'active-time' | 'loop' | 'died' | 'no_result' | 'session_cap' | 'harness' | 'turns';
export type DirectEscalation = 'fleet_escalate' | 'blocked' | 'rounds' | 'attempts' | 'target-conflict';
export type TaskId = number;
export type AccountName = string;
export type ProjectKey = string;   // "<source>/<org>/<repo>"
export interface Citation {
	path: string; lines?: [number, number][]; seconds?: [number, number][];
	region?: [number, number, number, number]; rev?: string; note?: string;
}                                                                                         // §4a
export interface CitationGroup { header: string; citations: Citation[] }
