// Column codecs shared by the store repositories (STEP-1-PLAN.md §2.3: JSON columns are TEXT
// holding JSON; booleans are INTEGER 0/1). node:sqlite binds only null, number, bigint, string
// and Buffer, so a repo must encode objects and booleans before binding and decode after reading.
//
// Reminder for repo authors: rows from node:sqlite have a null prototype, and the tests compare
// with assert.deepEqual (strict), so always build a plain object from the row; never return the
// raw row.

import type { DatabaseSync } from 'node:sqlite';

/** A value a repo may bind to a statement parameter. */
export type Param = string | number | null;

/** JSON text for a column; undefined and null both store SQL NULL. */
export function toJson(v: unknown): string | null {
  return v === undefined || v === null ? null : JSON.stringify(v);
}

/** Parse a JSON column; SQL NULL (or an empty cell) reads as null. */
export function fromJson<T = unknown>(s: unknown): T | null {
  return typeof s === 'string' ? (JSON.parse(s) as T) : null;
}

/** Boolean to INTEGER 0/1. */
export function toBool(b: boolean | null | undefined): number {
  return b ? 1 : 0;
}

/** INTEGER 0/1 (or NULL) to boolean. */
export function fromBool(n: unknown): boolean {
  return Number(n ?? 0) !== 0;
}

/** A nullable INTEGER/TEXT column as `T | null` (undefined and NULL both read as null). */
export function orNull<T>(v: unknown): T | null {
  return v === undefined || v === null ? null : (v as T);
}

/** A row as node:sqlite returns it, once read into a plain object by a repo's to*() function. */
export type Raw = Record<string, unknown>;

/** All rows of a query. */
export function rows(db: DatabaseSync, sql: string, ...params: Param[]): Raw[] {
  return db.prepare(sql).all(...params) as unknown as Raw[];
}

/** The first row of a query, or undefined. */
export function row(db: DatabaseSync, sql: string, ...params: Param[]): Raw | undefined {
  return db.prepare(sql).get(...params) as unknown as Raw | undefined;
}
