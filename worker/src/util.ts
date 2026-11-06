/** HTML-escapes text that came from a client or a person. */
export const esc = (v: string): string => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const enc = new TextEncoder();

/** Constant-time string equality: both sides are hashed first, so length leaks nothing either. */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest('SHA-256', enc.encode(s))));
  return crypto.subtle.timingSafeEqual(x!, y!);
}

/** The bearer token of an Authorization header, or undefined. */
export function bearer(req: Request): string | undefined {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('Authorization') ?? '');
  return m?.[1];
}

/** Whether `email` is on the comma-separated allowlist (case-insensitive; an empty list allows nobody). */
export function allowed(list: string, email: string): boolean {
  const e = email.trim().toLowerCase();
  return e !== '' && list.split(',').some((x) => x.trim().toLowerCase() === e);
}

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
