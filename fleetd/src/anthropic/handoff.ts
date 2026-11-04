// Sub-item 4h: a handoff fleetd builds from a Claude transcript (STEP-2-PLAN §2.8 4h, G445, G458; DESIGN §7 "a
// handoff a worker did not write is built from the stream-json transcript"). The contract is the header of
// test/anthropic/handoff.test.ts. Stub: the implementer fills it in.
//
// Used by stop `file`, a crash, an outage and 4k's restart branch. Read from the session's
// `<configDir>/projects/**/<session id>.jsonl` (the newest `.jsonl` there when no session id is given), else from
// the frames fleetd kept in memory (the last MAX_FRAMES, G458). Never throws.
//
// Seams changed from §2.8's sketch: a third `o` argument (frames, sessionId, secrets).

/** The first line of every built handoff. */
export const HANDOFF_HEADER = 'fleetd built this handoff from the transcript; the worker wrote none';
/** G445's bounds. */
export const LAST_TEXT_WORDS = 600;
export const LAST_CALLS = 30;
export const HANDOFF_WORDS = 1000;

export interface TranscriptOptions {
  /** fleetd's in-memory stream frames (assistant/user frames as parsed JSON), used when no transcript file is found. */
  frames?: readonly unknown[];
  /** The engine's session id: read the `<sessionId>.jsonl` anywhere under projects/. */
  sessionId?: string;
  /** redact.ts's secretForms(token): cut from the result. */
  secrets?: readonly string[];
}

/** The handoff text: HANDOFF_HEADER, `why`, the last assistant text (≤ LAST_TEXT_WORDS words), then the last
 *  LAST_CALLS tool calls (name and compact input), ≤ HANDOFF_WORDS words in all, no citations; undefined when neither
 *  the transcript nor the frames hold an assistant text or a tool call. */
export function transcriptHandoff(configDir: string, why: string, o: TranscriptOptions = {}): string | undefined {
  void configDir; void why; void o;
  throw new Error('not implemented');
}
