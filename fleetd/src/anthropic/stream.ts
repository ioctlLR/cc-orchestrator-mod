// Sub-item 4b: the stream reader. It turns `claude -p`'s stream-json stdout (src/anthropic/frames.ts) into
// StreamFacts: WorkerEvents for the gate, ledger and loop detector, usage for 4g, rate limits, retries, control
// frames for 4e, and the turn's outcome (from `result.is_error`, never `subtype`). Pure: no I/O, time only from the
// clock it is given. The full contract, rule by rule, is the header of test/anthropic/stream.test.ts.
// Stub: the implementer fills it in.

import type { StreamFact, StreamReaderOptions } from './frames.ts';

export type { StreamFact, StreamReaderOptions, Usage, RateLimit } from './frames.ts';

/** G458: 4 MiB; a longer line is `malformed`. */
export const MAX_LINE_LENGTH = 4 * 1024 * 1024;
/** How much of a malformed line is kept (after redaction). */
export const MALFORMED_KEEP = 4096;

export class StreamReader {
  constructor(o: StreamReaderOptions) {
    void o;
    throw new Error('not implemented');
  }

  /** Feed bytes as they arrive; returns the facts of every line completed by this chunk, in order. */
  push(chunk: Buffer | string): StreamFact[] {
    void chunk;
    throw new Error('not implemented');
  }

  /** The stream ended: parse a last unterminated line, flush pending usage; returns those facts. */
  end(): StreamFact[] {
    throw new Error('not implemented');
  }
}
