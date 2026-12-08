/** Product search helpers: LIKE escaping and the opaque list cursor. */

/** Escapes LIKE wildcards so user text is matched literally (used with ESCAPE of a backslash). */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export interface ListCursor {
  /** match rank (0 exact, 1 prefix, 2 contains; 0 for an unfiltered list) */
  r: number;
  /** lower-cased product name */
  n: string;
  /** product id */
  i: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function encodeCursor(c: ListCursor): string {
  return Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
}

/** Returns undefined for anything that is not a cursor this server produced. */
export function decodeCursor(text: string): ListCursor | undefined {
  if (text.length > 600) return undefined;
  try {
    const v: unknown = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
    if (typeof v !== 'object' || v === null) return undefined;
    const { r, n, i } = v as Record<string, unknown>;
    if (typeof r !== 'number' || ![0, 1, 2].includes(r)) return undefined;
    if (typeof n !== 'string' || n.length > 400) return undefined;
    if (typeof i !== 'string' || !UUID.test(i)) return undefined;
    return { r, n, i };
  } catch {
    return undefined;
  }
}
