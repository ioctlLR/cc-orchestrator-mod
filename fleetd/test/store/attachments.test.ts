// AttachmentRepo (STEP-1-PLAN.md §2.3, §3 3b; DESIGN §2 chat sessions and digest routing,
// G6 attachment expiry).
//
// NewAttachment: { session_id, cwd, project: ProjectKey | null, account, protocol, peer_uid, peer_pid }.
// Pinned (the plan is silent):
// - attach returns a fresh unique non-empty string id; attached_at = last_poll_at = clock.now().
// - touch(id, at) sets last_poll_at = at. detach(id) sets detached_at = clock.now().
// - Live = detached_at null and expired_at null.
// - expire(now, maxSilenceMs) marks expired_at = now on every live attachment whose
//   last_poll_at < now - maxSilenceMs (strictly older; one exactly at the bound survives) and
//   returns exactly those ids (order unspecified).
// - newestLive(account, project?): the live attachment of that account with the greatest
//   attached_at, in that project when one is given (undefined when
//   none is live there: the "else anywhere" fallback is the caller's second call without a
//   project), else anywhere.

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock } from '../helpers/clock.ts';
import { T0, memoryStore, sorted } from '../helpers/store.ts';
import type { Store } from '../../src/store/store.ts';

let clock: FakeClock;
let store: Store;

beforeEach(() => {
  clock = new FakeClock(T0);
  store = memoryStore(clock);
});
afterEach(() => store.close());

function attach(account: string, project: string | null): string {
  return store.attachments.attach({
    session_id: `s-${account}-${clock.now()}`, cwd: '/home/x/src/r', project, account,
    protocol: 1, peer_uid: 1000, peer_pid: 4242,
  });
}

describe('attachments', () => {
  it('attach then get: ids are unique, attached and polled now', () => {
    clock.advance(2);
    const a = attach('owner', 'github/o/r');
    const b = attach('owner', 'github/o/r');
    assert.equal(typeof a, 'string');
    assert.ok(a.length > 0);
    assert.notEqual(a, b);
    const row = store.attachments.get(a);
    assert.ok(row);
    assert.equal(row.id, a);
    assert.equal(row.account, 'owner');
    assert.equal(row.project, 'github/o/r');
    assert.equal(row.cwd, '/home/x/src/r');
    assert.equal(row.protocol, 1);
    assert.equal(row.peer_uid, 1000);
    assert.equal(row.peer_pid, 4242);
    assert.equal(row.attached_at, T0 + 2);
    assert.equal(row.last_poll_at, T0 + 2);
    assert.equal(row.detached_at, null);
    assert.equal(row.expired_at, null);
    assert.equal(store.attachments.get('nope'), undefined);
  });

  it('4b: notices is as given at attach (absent: on); setNotices changes it and throws on an unknown id', () => {
    const on = attach('owner', null);
    const off = store.attachments.attach({
      session_id: 's-off', cwd: '/', project: null, account: 'owner', protocol: 2, peer_uid: 1000, peer_pid: 1, notices: false,
    });
    assert.equal(store.attachments.get(on)?.notices, true);
    assert.equal(store.attachments.get(off)?.notices, false);
    store.attachments.setNotices(off, true);
    store.attachments.setNotices(on, false);
    assert.equal(store.attachments.get(off)?.notices, true);
    assert.equal(store.attachments.get(on)?.notices, false);
    assert.throws(() => store.attachments.setNotices('nope', true), /unknown attachment/);
  });

  it('touch moves last_poll_at; detach sets detached_at', () => {
    const a = attach('owner', null);
    store.attachments.touch(a, T0 + 5000);
    assert.equal(store.attachments.get(a)?.last_poll_at, T0 + 5000);
    clock.advance(6000);
    store.attachments.detach(a);
    assert.equal(store.attachments.get(a)?.detached_at, T0 + 6000);
  });

  it('expire returns exactly the live ids silent for longer than maxSilence, and marks them', () => {
    const silent = attach('owner', 'github/o/r');          // last poll T0
    const atBound = attach('owner', 'github/o/r');
    const fresh = attach('second', null);
    const detached = attach('owner', null);
    store.attachments.touch(atBound, T0 + 1000);
    store.attachments.touch(fresh, T0 + 14_000);
    store.attachments.detach(detached);                    // silent too, but detached

    const now = T0 + 16_000;
    const expired = store.attachments.expire(now, 15_000); // bound: last_poll_at < T0 + 1000
    assert.deepEqual(sorted(expired), [silent]);
    assert.equal(store.attachments.get(silent)?.expired_at, now);
    assert.equal(store.attachments.get(atBound)?.expired_at, null);
    assert.equal(store.attachments.get(detached)?.expired_at, null);

    // Already expired ones are not returned again.
    const later = store.attachments.expire(now + 1, 15_000);
    assert.deepEqual(sorted(later), [atBound]);
    assert.deepEqual(store.attachments.expire(now + 1, 15_000), []);
    assert.equal(store.attachments.get(fresh)?.expired_at, null);
  });

  it('newestLive in a project returns the account\'s newest live attachment there', () => {
    const older = attach('owner', 'github/o/r');
    clock.advance(10);
    const newer = attach('owner', 'github/o/r');
    clock.advance(10);
    attach('owner', 'github/o/other');                     // newer, but another project
    attach('second', 'github/o/r');                        // newer, but another account
    assert.equal(store.attachments.newestLive('owner', 'github/o/r')?.id, newer);

    store.attachments.detach(newer);
    assert.equal(store.attachments.newestLive('owner', 'github/o/r')?.id, older);
    store.attachments.expire(T0 + 1_000_000, 1);           // expires everything live
    assert.equal(store.attachments.newestLive('owner', 'github/o/r'), undefined);
  });

  it('newestLive in a project with no live attachment there is undefined (the caller falls back)', () => {
    attach('owner', 'github/o/other');
    assert.equal(store.attachments.newestLive('owner', 'github/o/r'), undefined);
  });

  it('newestLive without a project returns the account\'s newest live attachment anywhere', () => {
    attach('owner', 'github/o/r');
    clock.advance(10);
    const projectless = attach('owner', null);
    assert.equal(store.attachments.newestLive('owner')?.id, projectless);
    clock.advance(10);
    const newer = attach('owner', null);
    assert.equal(store.attachments.newestLive('owner')?.id, newer);
    clock.advance(10);
    attach('second', 'github/o/r');
    assert.equal(store.attachments.newestLive('owner')?.id, newer);
    assert.equal(store.attachments.newestLive('nobody'), undefined);
  });

  it('detach throws on an unknown id and the second time; touch throws on an unknown id', () => {
    const id = attach('owner', 'github/o/r');
    assert.throws(() => store.attachments.detach('nope'), /unknown attachment/);
    assert.throws(() => store.attachments.touch('nope', T0 + 1), /unknown attachment/);
    clock.advance(10);
    store.attachments.detach(id);
    clock.advance(10);
    assert.throws(() => store.attachments.detach(id), /already detached/);
    assert.equal(store.attachments.get(id)?.detached_at, T0 + 10);
  });

  it('newestLive ranks by attach time, not by last poll', () => {
    const first = attach('owner', 'github/o/r');
    clock.advance(10);
    const second = attach('owner', 'github/o/r');
    store.attachments.touch(first, T0 + 500);
    assert.equal(store.attachments.newestLive('owner', 'github/o/r')?.id, second);
  });
});
