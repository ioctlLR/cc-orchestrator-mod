// L1 digest: the digest wakes of one poll batched into one turn's text, which 4e submits with
// $.prompt.submit and acks once it resolves (STEP-4-PLAN L1, G65, G67, G87; DESIGN §2, §7).
// Pure: no `$`, no imports, no Node APIs. Count bytes with `new TextEncoder().encode(s).length`
// (the engine declares TextEncoder; Buffer does not exist there).
// Rules (test/mod-lib/digest.test.ts):
//  1. Keep only `kind: 'digest'` items (a guard: F1 sends no other kind); none left → null.
//  2. Sort them by ascending id (newest last), whatever the input order.
//  3. Each wake is one entry `fleetd: <text>` starting a line, the prefix written once per wake
//     (multi-line text stays inside its entry). Entries are joined by a plain separator (a newline).
//  4. The whole text is at most capBytes UTF-8 bytes (default DIGEST_CAP_BYTES = 8192).
//  5. Add entries oldest first while they fit. When a wake does not fit, it and every newer wake
//     overflow whole (never cut), and the text ends with the line `and N more to follow`,
//     N = overflow.length. Reserve room for that line before deciding what fits.
//  6. The oldest wake is always delivered: if its entry (plus the "more" line when others overflow)
//     is over the cap, cut its text to fit, keeping its start, at a character boundary: whole code
//     points only (never half a surrogate pair, so never a U+FFFD once encoded). Keep as much as fits.
//  7. delivered = ids in the text, ascending (a prefix of the sorted ids, never empty);
//     overflow = the rest, ascending. The field is `overflow`, not `deferred` (G66's name in $.state).
//  8. No output without the oldest entry first: the text starts with `fleetd:`.

/** A poll_wakes `wakes` item: the digest shape only (G88; F1's DigestWake). A fast-forward request
 * is not a wake: it rides beside them as `ff_requests` (4f's). */
export type Wake = { id: number; kind: 'digest'; text: string; roots: number[] }

export const DIGEST_CAP_BYTES = 8192

export type DigestTurn = { text: string; delivered: number[]; overflow: number[] }

export function formatDigestTurn(wakes: readonly Wake[], capBytes: number = DIGEST_CAP_BYTES): DigestTurn | null {
  const enc = new TextEncoder()
  const b = (s: string) => enc.encode(s).length
  const digests = wakes
    .filter((w) => w.kind === 'digest') // a guard: F1 sends digests only
    .sort((a, c) => a.id - c.id)
  if (digests.length === 0) return null
  const entries = digests.map((w) => `fleetd: ${w.text}`)
  const total = entries.length
  for (let k = total; k >= 1; k--) {
    const n = total - k
    const moreLine = n > 0 ? `\nand ${n} more to follow` : ''
    const body = entries.slice(0, k).join('\n')
    if (b(body + moreLine) <= capBytes) {
      return {
        text: body + moreLine,
        delivered: digests.slice(0, k).map((w) => w.id),
        overflow: digests.slice(k).map((w) => w.id),
      }
    }
  }
  // Even the oldest entry alone is over the cap: cut its text to fit, at a character boundary.
  const n = total - 1
  const moreLine = n > 0 ? `\nand ${n} more to follow` : ''
  const prefix = 'fleetd: '
  // Clamped at 0: when the cap is below the prefix plus the "more" line, the oldest wake is still
  // delivered (rule 6) with its text cut to nothing, so the text is `fleetd: ` and the "more" line.
  const budget = Math.max(0, capBytes - b(prefix) - b(moreLine))
  const text0 = digests[0]!.text
  let lo = 0
  let hi = text0.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (b(text0.slice(0, mid)) <= budget) lo = mid
    else hi = mid - 1
  }
  if (lo > 0 && (text0.charCodeAt(lo - 1) & 0xfc00) === 0xd800) lo-- // never end on a lone high surrogate
  return {
    text: prefix + text0.slice(0, lo) + moreLine,
    delivered: [digests[0]!.id],
    overflow: digests.slice(1).map((w) => w.id),
  }
}
