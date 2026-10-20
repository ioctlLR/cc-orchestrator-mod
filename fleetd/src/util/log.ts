// log: structured logging, one JSON line per call on stderr: { ts, level, msg, ...fields }.
// Never throws: unserializable fields (BigInt, cycles, Errors) are rendered, and a failure still writes one valid line.

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const RESERVED = new Set(['ts', 'level', 'msg']);

function makeReplacer(): (key: string, value: unknown) => unknown {
  const seen = new WeakSet<object>();
  return (_key, value) => {
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'object' && value !== null) {
      if (seen.has(value)) return '[Circular]';
      seen.add(value);
      if (value instanceof Error) {
        const code = (value as { code?: unknown }).code;
        return { name: value.name, message: value.message, ...(code === undefined ? {} : { code }), stack: value.stack };
      }
    }
    return value;
  };
}

export function log(level: LogLevel, msg: string, fields?: Record<string, unknown>): void {
  const ts = new Date().toISOString();
  let line: string;
  try {
    // fields cannot overwrite ts, level or msg; those three lead the line.
    const record: Record<string, unknown> = { ts, level, msg };
    if (fields) {
      for (const [k, v] of Object.entries(fields)) {
        if (!RESERVED.has(k)) record[k] = v;
      }
    }
    line = JSON.stringify(record, makeReplacer());
  } catch (error) {
    try {
      line = JSON.stringify({ ts, level, msg, logError: error instanceof Error ? error.message : String(error) });
    } catch {
      line = JSON.stringify({ ts, level, msg: '[unserializable]', logError: 'unserializable log record' });
    }
  }
  try {
    process.stderr.write(`${line}\n`);
  } catch {
    // a logger must never throw
  }
}
