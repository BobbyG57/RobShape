export const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
export const fail = (error: string, status: number, extra: Record<string, unknown> = {}) => json({ error, ...extra }, status);

/** Ids made by the app's uid(): letters, digits, _ and -. */
export const okId = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{1,80}$/.test(id);

export const MB = 1024 * 1024;
/** SQLite rows are capped at 2 MB or more depending on the product page; stay well under. */
export const CHUNK = MB;

/** The free plan's storage ran out (SQLITE_FULL). */
export const isFull = (err: unknown) => /SQLITE_FULL|database or disk is full|storage limit/i.test(String((err as Error)?.message ?? err));

/** A body of at most `max` bytes, or null when it is larger. Checked while reading, not just by its header. */
export async function readBody(req: Request, max: number): Promise<Uint8Array | null> {
  if (Number(req.headers.get('content-length') ?? 0) > max) return null;
  if (!req.body) return new Uint8Array();
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = req.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.byteLength; }
  return out;
}
