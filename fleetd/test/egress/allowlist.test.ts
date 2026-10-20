// Sub-item 3a: the egress proxy's host allowlist, pure (STEP-2-PLAN §2.5, §3 "3a", §6 G48; DESIGN §4
// Bootstrap "Egress", §6 Sandboxes, D-P6).
//
// Contract this file relies on, from ../../src/egress/allowlist.ts:
//   export type RefusalReason = 'not-listed' | 'port' | 'ip-literal' | 'blocked-address' | 'not-connect' | 'malformed';
//   export type Verdict =
//     | { ok: true; host: string; port: number; key: string }
//     | { ok: false; reason: 'not-listed' | 'port' | 'ip-literal' | 'malformed'; key: string };
//   export interface Allowlist {
//     readonly entries: string[];           // normalized "host:port", in the order given, deduped
//     check(authority: string): Verdict;    // the CONNECT request-target (authority form), verbatim
//   }
//   export function parseAllow(entries: string[]): Allowlist;   // throws an Error naming the bad entry
//   export function isBlockedAddress(address: string): boolean; // a resolver answer fleetd must not dial
//
// Rules pinned here that DESIGN.md and the plan leave implicit (G48 fills the rest):
//   - Allow entries are "host" (port 443) or "host:port". A host is LDH labels ([a-z0-9-], 1-63 chars,
//     not starting or ending with "-"), dot-separated, at most 253 chars, compared case-insensitively;
//     one trailing dot is accepted and dropped. An entry that is an IP literal (dotted, bracketed IPv6,
//     or a name whose last label is all digits or 0x-hex, which getaddrinfo would read as an address),
//     a wildcard, a scheme, a path, userinfo, an empty or doubled label, or a bad port throws naming it.
//   - Ports are decimal 1-65535 with no sign, no leading zero, no spaces.
//   - check() takes the authority form only: "host:port" with the port required (RFC 9110 §9.3.6) or
//     "[v6]:port". Anything else (no port, an absolute URI, a path, userinfo, whitespace, control bytes,
//     percent-escapes, non-ASCII, unbracketed IPv6) is 'malformed'.
//   - Order: malformed, then ip-literal, then not-listed (host absent), then port (host listed with
//     other ports only). Matching is exact on the normalized host: no suffix, prefix or parent match.
//   - key: the dedupe key for the refused log and close()'s list. "host:port" with the host normalized
//     (lowercase, no trailing dot); an IPv6 literal as "[addr]:port" lowercased; every malformed target
//     shares the one key "(malformed)" so unique garbage cannot grow the log.
//   - isBlockedAddress is true for anything that is not an IP address (fail closed) and for: 0.0.0.0/8,
//     10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24 (IETF protocol assignments),
//     192.168/16, 198.18/15 (benchmarking), 224/4, 240/4 (with 255.255.255.255); ::, ::1, ::/96
//     (IPv4-compatible), 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64, whatever the embedded address),
//     2002::/16 (all of 6to4, whatever the embedded address), 2001::/32 (all of Teredo, whatever
//     the embedded address; added after review, 2001:4860::/32 and the rest of 2001::/16 stay open), fe80::/10, fec0::/10 (deprecated
//     site-local), fc00::/7, ff00::/8, and ::ffff:0:0/96 (IPv4-mapped, in either text form) judged
//     by its embedded IPv4 address alone.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { isBlockedAddress, parseAllow } from '../../src/egress/allowlist.ts';

const ALLOW = ['api.anthropic.com', 'registry.npmjs.org:443', 'Files.Example.Test:8443'];

describe('parseAllow: entries', () => {
  it('normalizes host and default port, keeps order, dedupes', () => {
    const a = parseAllow(['API.Anthropic.COM', 'registry.npmjs.org.:443', 'x.test:8443', 'api.anthropic.com:443']);
    assert.deepEqual(a.entries, ['api.anthropic.com:443', 'registry.npmjs.org:443', 'x.test:8443']);
  });

  it('an empty list allows nothing', () => {
    const a = parseAllow([]);
    assert.deepEqual(a.entries, []);
    const v = a.check('api.anthropic.com:443');
    assert.equal(v.ok, false);
  });

  const bad = [
    '', ' ', ' api.example.com', 'api.example.com ', 'api.example.com\n',
    '127.0.0.1', '127.0.0.1:443', '10.0.0.1:443', '[::1]:443', '[::1]', '::1', '[2606:4700::1]:443',
    '2130706433', '2130706433:443', '127.1', '0x7f.0.0.1', '0x7f000001', '0177.0.0.1', 'host.0x7f',
    '*.example.com', '*.example.com:443', '*', 'example.*',
    'https://api.example.com', 'http://api.example.com:443', 'api.example.com/x', 'api.example.com:443/',
    'user@api.example.com', 'user:pw@api.example.com:443',
    'api.example.com:', 'api.example.com:0', 'api.example.com:65536', 'api.example.com:0443',
    'api.example.com:+443', 'api.example.com:443x', 'api.example.com:443:443', 'api.example.com: 443',
    'api..example.com', '.example.com', 'api.example.com..', '-api.example.com', 'api-.example.com',
    'api%2eexample.com', 'аpi.example.com' /* Cyrillic а */, 'a'.repeat(64) + '.com',
    'a.'.repeat(127) + 'com' /* 257 chars */,
  ];
  for (const entry of bad) {
    it(`refuses the entry ${JSON.stringify(entry)}, naming it`, () => {
      assert.throws(() => parseAllow(['ok.example.com', entry]), (e: unknown) => {
        assert.ok(e instanceof Error);
        assert.ok(e.message.includes(JSON.stringify(entry).slice(1, -1)) || e.message.includes(entry),
          `message names the entry: ${e.message}`);
        return true;
      });
    });
  }

  it('a 63-char label and a 253-char name are fine', () => {
    const label = 'a'.repeat(63);
    assert.deepEqual(parseAllow([`${label}.com`]).entries, [`${label}.com:443`]);
    const name = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`; // 253
    assert.equal(name.length, 253);
    assert.deepEqual(parseAllow([name]).entries, [`${name}:443`]);
  });
});

describe('Allowlist.check: allowed', () => {
  const a = parseAllow(ALLOW);
  const ok: [string, string, number][] = [
    ['api.anthropic.com:443', 'api.anthropic.com', 443],
    ['API.ANTHROPIC.COM:443', 'api.anthropic.com', 443],
    ['Api.Anthropic.Com:443', 'api.anthropic.com', 443],
    ['api.anthropic.com.:443', 'api.anthropic.com', 443],
    ['registry.npmjs.org:443', 'registry.npmjs.org', 443],
    ['files.example.test:8443', 'files.example.test', 8443],
  ];
  for (const [auth, host, port] of ok) {
    it(`allows ${auth}`, () => {
      assert.deepEqual(a.check(auth), { ok: true, host, port, key: `${host}:${port}` });
    });
  }
});

describe('Allowlist.check: refused', () => {
  const a = parseAllow(ALLOW);
  const cases: [string, string, string][] = [
    // a listed host on a port it is not listed for
    ['api.anthropic.com:80', 'port', 'api.anthropic.com:80'],
    ['api.anthropic.com:8443', 'port', 'api.anthropic.com:8443'],
    ['API.anthropic.com.:22', 'port', 'api.anthropic.com:22'],
    ['files.example.test:443', 'port', 'files.example.test:443'],
    ['registry.npmjs.org:65535', 'port', 'registry.npmjs.org:65535'],
    // exact match only
    ['evil.example:443', 'not-listed', 'evil.example:443'],
    ['EVIL.Example.:443', 'not-listed', 'evil.example:443'],
    ['api.anthropic.com.evil.example:443', 'not-listed', 'api.anthropic.com.evil.example:443'],
    ['evilapi.anthropic.com:443', 'not-listed', 'evilapi.anthropic.com:443'],
    ['x.api.anthropic.com:443', 'not-listed', 'x.api.anthropic.com:443'],
    ['anthropic.com:443', 'not-listed', 'anthropic.com:443'],
    ['api.anthropic.co:443', 'not-listed', 'api.anthropic.co:443'],
    ['api-anthropic.com:443', 'not-listed', 'api-anthropic.com:443'],
    ['localhost:443', 'not-listed', 'localhost:443'],
    // IP literals, whatever the address
    ['127.0.0.1:443', 'ip-literal', '127.0.0.1:443'],
    ['8.8.8.8:443', 'ip-literal', '8.8.8.8:443'],
    ['169.254.169.254:80', 'ip-literal', '169.254.169.254:80'],
    ['0.0.0.0:443', 'ip-literal', '0.0.0.0:443'],
    ['[::1]:443', 'ip-literal', '[::1]:443'],
    ['[2606:4700::1]:443', 'ip-literal', '[2606:4700::1]:443'],
    ['[2606:4700::ABCD]:443', 'ip-literal', '[2606:4700::abcd]:443'],
    // The key keeps the dotted tail: RFC 5952 §5 recommends the mixed notation for IPv4-mapped
    // addresses, so this is the canonical text form, not "[::ffff:7f00:1]".
    ['[::ffff:127.0.0.1]:443', 'ip-literal', '[::ffff:127.0.0.1]:443'],
    // names getaddrinfo reads as addresses
    ['2130706433:443', 'ip-literal', '2130706433:443'],
    ['127.1:443', 'ip-literal', '127.1:443'],
    ['0x7f000001:443', 'ip-literal', '0x7f000001:443'],
    ['0x7f.0.0.1:443', 'ip-literal', '0x7f.0.0.1:443'],
    ['0177.0.0.1:443', 'ip-literal', '0177.0.0.1:443'],
    ['api.anthropic.0x1:443', 'ip-literal', 'api.anthropic.0x1:443'],
    // not the authority form
    ['api.anthropic.com', 'malformed', '(malformed)'],
    ['api.anthropic.com:', 'malformed', '(malformed)'],
    [':443', 'malformed', '(malformed)'],
    ['', 'malformed', '(malformed)'],
    ['api.anthropic.com:0', 'malformed', '(malformed)'],
    ['api.anthropic.com:65536', 'malformed', '(malformed)'],
    ['api.anthropic.com:99999999999999999999443', 'malformed', '(malformed)'],
    ['api.anthropic.com:0443', 'malformed', '(malformed)'],
    ['api.anthropic.com:+443', 'malformed', '(malformed)'],
    ['api.anthropic.com:-443', 'malformed', '(malformed)'],
    ['api.anthropic.com:443x', 'malformed', '(malformed)'],
    ['api.anthropic.com:0x1bb', 'malformed', '(malformed)'],
    ['api.anthropic.com:443:443', 'malformed', '(malformed)'],
    ['api.anthropic.com: 443', 'malformed', '(malformed)'],
    ['api.anthropic.com :443', 'malformed', '(malformed)'],
    [' api.anthropic.com:443', 'malformed', '(malformed)'],
    ['api.anthropic.com:443 ', 'malformed', '(malformed)'],
    ['api.anthropic.com\t:443', 'malformed', '(malformed)'],
    ['api.anthropic.com\0:443', 'malformed', '(malformed)'],
    ['api.anthropic.com:443\r\n', 'malformed', '(malformed)'],
    ['api.anthropic.com:443/', 'malformed', '(malformed)'],
    ['api.anthropic.com:443/v1/messages', 'malformed', '(malformed)'],
    ['http://api.anthropic.com:443', 'malformed', '(malformed)'],
    ['https://api.anthropic.com', 'malformed', '(malformed)'],
    ['//api.anthropic.com:443', 'malformed', '(malformed)'],
    ['user@api.anthropic.com:443', 'malformed', '(malformed)'],
    ['api.anthropic.com:443@evil.example:443', 'malformed', '(malformed)'],
    ['evil.example:443#api.anthropic.com:443', 'malformed', '(malformed)'],
    ['evil.example:443?api.anthropic.com:443', 'malformed', '(malformed)'],
    ['api..anthropic.com:443', 'malformed', '(malformed)'],
    ['.api.anthropic.com:443', 'malformed', '(malformed)'],
    ['api.anthropic.com..:443', 'malformed', '(malformed)'],
    ['-api.anthropic.com:443', 'malformed', '(malformed)'],
    ['api%2eanthropic.com:443', 'malformed', '(malformed)'],
    ['api.anthropic.com%3a443', 'malformed', '(malformed)'],
    ['аpi.anthropic.com:443', 'malformed', '(malformed)'], // Cyrillic а
    ['api.anthropic.com​:443', 'malformed', '(malformed)'], // zero-width space
    [`${'a'.repeat(64)}.com:443`, 'malformed', '(malformed)'],
    ['::1:443', 'malformed', '(malformed)'],
    ['[::1]', 'malformed', '(malformed)'],
    ['[::1:443', 'malformed', '(malformed)'],
    ['[::1]:', 'malformed', '(malformed)'],
    ['[::1]443', 'malformed', '(malformed)'],
    ['[api.anthropic.com]:443', 'malformed', '(malformed)'],
    ['[127.0.0.1]:443', 'malformed', '(malformed)'],
  ];
  for (const [auth, reason, key] of cases) {
    it(`refuses ${JSON.stringify(auth)} as ${reason}`, () => {
      assert.deepEqual(a.check(auth), { ok: false, reason, key });
    });
  }

  // A zone id is never an allowed target; whether it reads as an IP literal or as malformed is the
  // implementer's call.
  for (const auth of ['[fe80::1%25eth0]:443', '[fe80::1%eth0]:443']) {
    it(`refuses ${JSON.stringify(auth)}`, () => {
      const v = a.check(auth);
      assert.equal(v.ok, false);
      if (!v.ok) assert.ok(v.reason === 'ip-literal' || v.reason === 'malformed', v.reason);
    });
  }

  it('check never throws on hostile input', () => {
    for (const s of ['\u0000'.repeat(10_000), ':'.repeat(5000), '['.repeat(5000), 'a'.repeat(100_000) + ':443',
      '\ud800:443', '%00:443', 'api.anthropic.com:443\u0000']) {
      const v = a.check(s);
      assert.equal(v.ok, false);
    }
  });
});

describe('isBlockedAddress', () => {
  const blocked = [
    '0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.255',
    '127.0.0.1', '127.8.9.10', '127.255.255.255', '169.254.0.1', '169.254.169.254',
    '172.16.0.1', '172.20.1.1', '172.31.255.255', '192.168.0.1', '192.168.255.255',
    '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255',
    '::', '::1', '0:0:0:0:0:0:0:1', '::127.0.0.1', '::7f00:1',
    'fe80::1', 'FE80::1', 'febf::1', 'fc00::1', 'fd12:3456::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::FFFF:7F00:0001', '::ffff:10.0.0.1', '::ffff:169.254.169.254',
    '::ffff:192.168.1.1', '0:0:0:0:0:ffff:127.0.0.1',
    // 192.0.0.0/24 and 198.18.0.0/15
    '192.0.0.0', '192.0.0.1', '192.0.0.8', '192.0.0.170', '192.0.0.255',
    '198.18.0.0', '198.18.0.1', '198.19.0.1', '198.19.255.255',
    // IPv4-mapped, judged by the embedded address
    '::ffff:100.64.0.1', '::ffff:192.0.0.1', '::ffff:198.18.0.1', '::ffff:c612:1', '::ffff:0.0.0.0',
    '::ffff:224.0.0.1', '::ffff:255.255.255.255',
    // NAT64 (well-known and local-use prefixes), whatever the embedded address
    '64:ff9b::', '64:ff9b::7f00:1', '64:ff9b::127.0.0.1', '64:ff9b::8.8.8.8', '64:ff9b::808:808',
    '64:FF9B::A00:1', '0064:ff9b:0000:0000:0000:0000:0808:0808',
    '64:ff9b:1::', '64:ff9b:1::1', '64:ff9b:1::8.8.8.8', '64:ff9b:1:ffff:ffff:ffff:ffff:ffff',
    // all of 6to4, whatever the embedded address
    '2002::', '2002::1', '2002:7f00:1::1', '2002:808:808::1', '2002:a00:1::1', '2002:ffff:ffff::1',
    '2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
    // all of Teredo 2001::/32, whatever the embedded address
    '2001::', '2001::1', '2001:0:4136:e378:8000:63bf:3fff:fdd2', '2001:0000:ffff:ffff:ffff:ffff:ffff:ffff',
    // deprecated site-local fec0::/10
    'fec0::', 'fec0::1', 'FEC0::1', 'fed0::1', 'feff:ffff::1',
    // not addresses at all: fail closed
    '', 'localhost', 'api.anthropic.com', '2130706433', '127.1', '1.2.3', '1.2.3.4.5', '256.1.1.1',
    '[::1]', 'fe80::1%eth0', ' 8.8.8.8',
  ];
  for (const a of blocked) {
    it(`blocks ${JSON.stringify(a)}`, () => assert.equal(isBlockedAddress(a), true));
  }

  const open = [
    '8.8.8.8', '1.1.1.1', '93.184.216.34', '160.79.104.10', '9.255.255.255', '11.0.0.1', '100.63.255.255',
    '100.128.0.1', '126.255.255.255', '128.0.0.1', '169.253.0.1', '169.255.0.1', '172.15.255.255',
    '172.32.0.1', '192.167.255.255', '192.169.0.1', '223.255.255.255',
    '191.255.255.255', '192.0.1.1', '198.17.255.255', '198.20.0.1',
    '2606:4700::1', '2a00:1450:4001::200e', '2607:6bc0::10', '::ffff:8.8.8.8', '::ffff:808:808',
    '::ffff:160.79.104.10', '::ffff:198.20.0.1', '2003::1', '2001:4860:4860::8888', '2001:4860::1', '2001:1:0:0:0:0:0:1' /* just past Teredo */, 'fbff::1',
  ];
  for (const a of open) {
    it(`does not block ${a}`, () => assert.equal(isBlockedAddress(a), false));
  }
});
