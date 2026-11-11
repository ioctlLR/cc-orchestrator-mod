// Sub-item 4f: item 4's config keys (STEP-2-PLAN §3 Item 4 4f; G438, G441, G444, G455; DESIGN §12).
//
// policy.json gains, each optional with its default (schemas.ts prefault, as the other policy keys):
//   anthropic_levers { slow: 0.8, steer: 0.9, cap: 1.0 }   G438; each key defaults on its own; each a positive
//                                                           number; strict; proposed: slow <= steer <= cap
//   anthropic_max_turns: retired (D-P19(4), owner 2026-11-11: no default turn limit): a deployed file may hold it,
//                                                           read as nothing, any value
//   stop_turn_grace_ms: 30000                               G444; a positive integer
//   handoff_deadline_ms: 120000                             G444; a positive integer
// agents/<type>.json gains max_turns?: a positive integer, no default anywhere (absent: no --max-turns, D-P19(4)).
// The committed fixtures still load unchanged, with the defaults in place. config.example/accounts/owner.json
// exists (G455): the basic fixture's account, unix_user the owner's login.
// types.ts gains the same fields (schemas.ts's Drift checks keep the two equal).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { AccountSchema, AgentTypeSchema, PolicySchema, parseFile } from '../../src/config/schemas.ts';
import { loadConfig } from '../../src/config/load.ts';
import { BASIC_CONFIG, copyBasic, loadDeps } from '../helpers/config-tree.ts';
import { tmpDir } from '../helpers/tmp.ts';

const EXAMPLE = join(import.meta.dirname, '..', '..', '..', 'config.example');

type Json = any;
const fixture = (rel: string): Json => JSON.parse(readFileSync(join(BASIC_CONFIG, rel), 'utf8'));

function accepts(schema: { safeParse(v: unknown): any }, v: unknown): Json {
  const r = schema.safeParse(v);
  assert.ok(r.success, r.success ? '' : `expected accept, got: ${r.error.message}`);
  return r.data;
}

function rejects(schema: { safeParse(v: unknown): any }, v: unknown, what: string): void {
  const r = schema.safeParse(v);
  assert.ok(!r.success, `expected ${what} to be refused`);
}

const LEVERS = { slow: 0.8, steer: 0.9, cap: 1.0 };

describe('policy.json: item 4 keys (G438, G441, G444)', () => {
  it('the basic fixture (none of the keys) parses with every default', () => {
    const p = accepts(PolicySchema, fixture('policy.json'));
    assert.deepEqual(p.anthropic_levers, LEVERS);
    assert.equal(p.anthropic_max_turns, undefined, 'no default (D-P19(4))');
    assert.equal(p.stop_turn_grace_ms, 30_000);
    assert.equal(p.handoff_deadline_ms, 120_000);
  });

  it('an empty policy.json gets the same defaults', () => {
    const p = accepts(PolicySchema, {});
    assert.deepEqual(p.anthropic_levers, LEVERS);
    assert.equal(p.anthropic_max_turns, undefined, 'no default (D-P19(4))');
    assert.equal(p.stop_turn_grace_ms, 30_000);
    assert.equal(p.handoff_deadline_ms, 120_000);
  });

  it('given values are kept', () => {
    const p = accepts(PolicySchema, {
      ...fixture('policy.json'),
      anthropic_levers: { slow: 0.6, steer: 0.75, cap: 0.95 },
      stop_turn_grace_ms: 10_000, handoff_deadline_ms: 60_000,
    });
    assert.deepEqual(p.anthropic_levers, { slow: 0.6, steer: 0.75, cap: 0.95 });
    assert.equal(p.stop_turn_grace_ms, 10_000);
    assert.equal(p.handoff_deadline_ms, 60_000);
  });

  it('each lever defaults on its own', () => {
    assert.deepEqual(accepts(PolicySchema, { anthropic_levers: { slow: 0.7 } }).anthropic_levers, { slow: 0.7, steer: 0.9, cap: 1.0 });
    assert.deepEqual(accepts(PolicySchema, { anthropic_levers: { cap: 1.2 } }).anthropic_levers, { slow: 0.8, steer: 0.9, cap: 1.2 });
    assert.deepEqual(accepts(PolicySchema, { anthropic_levers: {} }).anthropic_levers, LEVERS);
  });

  it('anthropic_levers is strict: an unknown key is refused', () => {
    rejects(PolicySchema, { anthropic_levers: { ...LEVERS, pace: 0.5 } }, 'anthropic_levers.pace');
  });

  it('a lever that is not a positive number is refused', () => {
    for (const bad of ['0.8', 0, -0.1, null, true]) {
      rejects(PolicySchema, { anthropic_levers: { slow: bad } }, `slow: ${JSON.stringify(bad)}`);
    }
  });

  it('the levers are ordered: slow <= steer <= cap (proposed), equal values allowed', () => {
    rejects(PolicySchema, { anthropic_levers: { slow: 0.95, steer: 0.9, cap: 1.0 } }, 'slow > steer');
    rejects(PolicySchema, { anthropic_levers: { slow: 0.8, steer: 1.1, cap: 1.0 } }, 'steer > cap');
    rejects(PolicySchema, { anthropic_levers: { steer: 0.7 } }, 'steer below the default slow');
    accepts(PolicySchema, { anthropic_levers: { slow: 0.9, steer: 0.9, cap: 0.9 } });
  });

  for (const key of ['stop_turn_grace_ms', 'handoff_deadline_ms']) {
    it(`${key} must be a positive integer`, () => {
      for (const bad of [0, -1, 1.5, '100', null]) rejects(PolicySchema, { [key]: bad }, `${key}: ${JSON.stringify(bad)}`);
      assert.equal(accepts(PolicySchema, { [key]: 1 })[key], 1);
    });
  }

  it('parseFile names the offending key', () => {
    const r = parseFile('policy', JSON.stringify({ stop_turn_grace_ms: 0 }));
    assert.equal(r.ok, false);
    assert.match((r as { message: string }).message, /stop_turn_grace_ms/);
  });

  it('a retired anthropic_max_turns, any value, is read as nothing (D-P19(4))', () => {
    for (const v of [100, 0, 'x']) assert.equal(accepts(PolicySchema, { anthropic_max_turns: v }).anthropic_max_turns, undefined);
  });
});

describe('agents/<type>.json: max_turns? (G441)', () => {
  it('a fixture without it parses unchanged, max_turns absent', () => {
    const a = accepts(AgentTypeSchema, fixture('agents/judge.json'));
    assert.ok(!('max_turns' in a) || a.max_turns === undefined);
  });

  it('a positive integer is kept, on a claude type and on an esa type', () => {
    assert.equal(accepts(AgentTypeSchema, { ...fixture('agents/judge.json'), max_turns: 7 }).max_turns, 7);
    const esa = fixture('agents/implementer.json');
    assert.ok(esa.profile !== undefined, 'precondition: implementer is an esa type');
    assert.equal(accepts(AgentTypeSchema, { ...esa, max_turns: 3 }).max_turns, 3);
  });

  it('zero, negative, fractional or a string is refused', () => {
    for (const bad of [0, -2, 2.5, '7']) {
      rejects(AgentTypeSchema, { ...fixture('agents/judge.json'), max_turns: bad }, `max_turns: ${JSON.stringify(bad)}`);
    }
  });
});

describe('the fixtures still load, with the new defaults (loadConfig)', () => {
  it('the basic tree loads with no errors and the policy defaults in place', () => {
    const dir = copyBasic(tmpDir('fleetd-4f-config-'));
    const cfg = loadConfig(dir, loadDeps());
    assert.deepEqual(cfg.errors, []);
    const p = cfg.policy as Json;
    assert.deepEqual(p.anthropic_levers, LEVERS);
    assert.equal(p.anthropic_max_turns, undefined, 'no default (D-P19(4))');
    assert.equal(p.stop_turn_grace_ms, 30_000);
    assert.equal(p.handoff_deadline_ms, 120_000);
    assert.equal((cfg.agents.get('judge') as Json).max_turns, undefined);
  });

  it("an agent type's max_turns and the policy keys come through the loader", () => {
    const dir = copyBasic(tmpDir('fleetd-4f-config-'), {
      agents: { judge: { ...fixture('agents/judge.json'), max_turns: 12 } },
      policy: { ...fixture('policy.json'), anthropic_levers: { slow: 0.5 } },
    });
    const cfg = loadConfig(dir, loadDeps());
    assert.deepEqual(cfg.errors, []);
    assert.equal((cfg.agents.get('judge') as Json).max_turns, 12);
    assert.deepEqual((cfg.policy as Json).anthropic_levers, { slow: 0.5, steer: 0.9, cap: 1.0 });
  });
});

describe('config.example/accounts/owner.json (G455)', () => {
  const file = join(EXAMPLE, 'accounts', 'owner.json');

  it('exists and is a valid account', () => {
    assert.ok(existsSync(file), `${file} is missing`);
    accepts(AccountSchema, JSON.parse(readFileSync(file, 'utf8')));
  });

  it("is the basic fixture's owner account, unix_user the owner's login (afward)", () => {
    const example = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(example.unix_user, 'afward');
    assert.deepEqual(example, fixture('accounts/owner.json'));
  });

  it('holds no token beside it', () => {
    assert.ok(!existsSync(join(EXAMPLE, 'accounts', 'owner.token')));
  });
});
