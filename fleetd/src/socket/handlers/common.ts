// Rules shared by the 6c socket handlers, written once (STEP-1-PLAN §2.6, §3 6c). The source of
// every rule is the header of test/socket/handlers.test.ts; the handlers import from here and
// repeat none of it.
//
// 1. Which account. A non-acting call (status, endpoints, create_task, cancel, retry, answer)
//    acts for the ATTACHMENT's account: attachmentAccount(ctx). An acting call (approve, deny,
//    grants, revoke) acts for the PEER's account, ctx.actingAccount, whatever the attachment
//    claims: peerAccount(ctx).
// 2. A pipeline's account is its `pipelines` row's; a node's pipeline is pipelines.get(task.root):
//    taskAndPipeline(store, id) (404 when the task or its pipeline is unknown).
// 3. Refusals are CallErrors: 400 bad_request, 404 not_found, 409 conflict, and 403 forbidden_peer
//    (the protocol's only 403 code) for every account refusal. Check order: schema (400, the
//    server's), unknown id (404), account (403), state (409).
// 4. Account checks: assertPipelineAccount (only the pipeline's own account), assertPipelineOrEngineer
//    (the pipeline's account or the engineer), assertRoutedTo (the person the pipeline's asks and
//    questions are routed to: its account when that is the engineer, else the engineer; §3).
// 5. The gate's refusals are Errors carrying `code` (GateError): not_found → 404, conflict → 409,
//    forbidden → 403 forbidden_peer. Any other Error from the gate or the engine (no code) is
//    500 internal and its text is not answered: guard() / mapError().
// 6. Schemas are strict (an unknown key, the envelope aside, is 400); ids are positive integers;
//    exactly-one-of bodies are checked by exactlyOne().
// 7. A user check (G15), shared by approve { check } and deny { check }: assertPendingUserCheck.

import { engineerOf } from '../../config/engineer.ts';
import { z } from 'zod';

import type { AccountName, TaskId } from '../../domain.ts';
import type { FleetConfig } from '../../config/types.ts';
import type { EndpointHealth } from '../../router/monitor.ts';
import { GateError } from '../../policy/gate.ts';
import type { PipelineRow } from '../../store/pipelines.ts';
import type { Store } from '../../store/store.ts';
import type { TaskRow } from '../../store/tasks.ts';
import { log } from '../../util/log.ts';
import { ESCALATION_NODE, QUESTION_NODE } from '../../templates/ladder.ts';
import { CallError, type HandlerCtx } from '../protocol.ts';

// ---------------------------------------------------------------------------------------------
// Zod helpers

/** A positive integer id. */
export const idSchema = z.number().int().positive();

/** A strict object: an unknown key is a schema failure (400). */
export const strict = <T extends z.ZodRawShape>(shape: T) => z.strictObject(shape);

/** `.refine` predicate: exactly one of `keys` is present (not undefined) in the body. */
export function exactlyOne(keys: readonly string[]): (o: Record<string, unknown>) => boolean {
  return (o) => keys.filter((k) => o[k] !== undefined).length === 1;
}

/** The three-way target of approve / deny. */
export const askScopeSchema = z.enum(['once', 'task', 'type']);

// ---------------------------------------------------------------------------------------------
// Errors

export const notFound = (what: string): CallError => new CallError('not_found', `${what}: not found`);
export const conflict = (msg: string): CallError => new CallError('conflict', msg);
export const forbidden = (msg: string): CallError => new CallError('forbidden_peer', msg);
export const badRequest = (msg: string): CallError => new CallError('bad_request', msg);

const GATE_CODES = {
  not_found: 'not_found', conflict: 'conflict', forbidden: 'forbidden_peer',
} as const;

/**
 * Map what the gate or the engine threw: a CallError stays; a GateError maps by its code
 * (not_found → 404, conflict → 409, forbidden → 403 forbidden_peer); anything else is
 * 500 internal with a fixed text (the original is logged, never answered).
 */
export function mapError(e: unknown): CallError {
  if (e instanceof CallError) return e;
  if (e instanceof GateError) return new CallError(GATE_CODES[e.code], e.message);
  log('error', 'socket handler: unexpected error', { err: e });
  return new CallError('internal', 'internal error');
}

/** Run `fn`, mapping whatever it throws with mapError. Works for sync and async fn. */
export async function guard<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw mapError(e);
  }
}

// ---------------------------------------------------------------------------------------------
// Which account

/** The envelope's attachment (every call but attach has one). */
export function attachmentOf(ctx: HandlerCtx): NonNullable<HandlerCtx['attachment']> {
  if (!ctx.attachment) throw new CallError('internal', 'internal error');
  return ctx.attachment;
}

/** The account a non-acting call acts for: the attachment's. */
export function attachmentAccount(ctx: HandlerCtx): AccountName {
  return attachmentOf(ctx).account;
}

/** The account an acting call acts for: the peer's (the server refuses an acting call without one). */
export function peerAccount(ctx: HandlerCtx): AccountName {
  if (ctx.actingAccount === undefined) throw forbidden('this uid is not an account of this fleet');
  return ctx.actingAccount;
}

// ---------------------------------------------------------------------------------------------
// Pipelines

export { engineerOf } from '../../config/engineer.ts';

/** The task and the pipeline it belongs to (a root's is its own); 404 when either is unknown. */
export function taskAndPipeline(store: Store, id: TaskId): { task: TaskRow; pipeline: PipelineRow } {
  const task = store.tasks.get(id);
  if (!task) throw notFound(`task ${id}`);
  const pipeline = store.pipelines.get(task.root);
  if (!pipeline) throw notFound(`pipeline of task ${id}`);
  return { task, pipeline };
}

/** Only the pipeline's own account. */
export function assertPipelineAccount(pipeline: PipelineRow, account: AccountName): void {
  if (pipeline.account !== account) throw forbidden(`pipeline ${pipeline.root} belongs to another account`);
}

/** The pipeline's account, or the engineer (engineering escalations reach the owner; §3, §4). */
export function assertPipelineOrEngineer(cfg: FleetConfig, pipeline: PipelineRow, account: AccountName): void {
  if (pipeline.account === account) return;
  if (cfg.accounts.get(account)?.engineer) return;
  throw forbidden(`pipeline ${pipeline.root} belongs to another account`);
}

/** The person a pipeline's asks and questions go to: its account if that is the engineer, else the engineer. */
export function routedToOf(cfg: FleetConfig, pipeline: PipelineRow): AccountName {
  if (cfg.accounts.get(pipeline.account)?.engineer) return pipeline.account;
  return engineerOf(cfg) ?? pipeline.account;
}

/** Only the account the pipeline's asks and questions are routed to. */
export function assertRoutedTo(cfg: FleetConfig, pipeline: PipelineRow, account: AccountName): void {
  if (routedToOf(cfg, pipeline) !== account) throw forbidden(`pipeline ${pipeline.root} is routed to another account`);
}

/**
 * A user check (performer user, fn check) waiting for its person (G15), for approve / deny
 * { check }: unknown task → 404; its pipeline's account ≠ `account` → 403; not performed by
 * user, not a check, or not needs-approval → 409.
 */
export function assertPendingUserCheck(store: Store, id: TaskId, account: AccountName, cfg: FleetConfig): TaskRow {
  const { task, pipeline } = taskAndPipeline(store, id);
  // The ladder's user rung reaches the engineer (userRungAccount), so the engineer may answer it on any pipeline
  // (2026-11-15: it was raised to the engineer and refused to them); every other user check stays the pipeline's (G35).
  if (task.node === ESCALATION_NODE || task.node === QUESTION_NODE) assertPipelineOrEngineer(cfg, pipeline, account);
  else assertPipelineAccount(pipeline, account);
  if (task.performer?.kind !== 'user' || task.fn !== 'check') throw conflict(`task ${id} is not a user check`);
  if (task.state !== 'needs-approval') throw conflict(`task ${id} is ${task.state}, not waiting for a person`);
  return task;
}

// ---------------------------------------------------------------------------------------------
// Endpoint health

/** A config_error reduced to its state (its reason and message are the key's status, G10). */
export type ReducedConfigError = { state: 'config_error' };

/** The health a peer sees: verbatim for an allowlisted one; a config_error reduced for any other. */
export type VisibleHealth = EndpointHealth | ReducedConfigError;

export function visibleHealth(health: EndpointHealth, allowlisted: boolean): VisibleHealth {
  if (allowlisted || health.state !== 'config_error') return health;
  return { state: 'config_error' };
}
