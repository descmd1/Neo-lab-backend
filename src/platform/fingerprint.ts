import { createHash } from 'node:crypto';

/** SHA-256 of a JSON-like value that does not depend on the order of object keys. */
export function fingerprint(value: unknown): string {
  const canonical = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canonical);
    if (v === null || typeof v !== 'object' || v instanceof Date) return v;
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([, x]) => x !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, x]) => [k, canonical(x)]),
    );
  };
  return createHash('sha256')
    .update(JSON.stringify({ value: canonical(value) }))
    .digest('hex');
}
