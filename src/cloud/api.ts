/** Calls to the RobShape server (server/src). Same address as the app, so sign-in cookies just work. */

export type Trouble = 'offline' | 'signedOut' | 'full' | 'refused';

export class ApiError extends Error {
  constructor(
    public trouble: Trouble,
    public status: number,
    message: string,
    public data: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface LockInfo {
  doc: string;
  session: string;
  user: string;
  label: string;
  since: number;
  /** held by you, on another computer or tab */
  you: boolean;
}

export async function call(method: string, path: string, body?: unknown, opts: { keepalive?: boolean } = {}): Promise<Response> {
  const raw = body instanceof Blob;
  let res: Response;
  try {
    res = await fetch('/api' + path, {
      method,
      headers: { 'x-robshape': '1', ...(raw || body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
      redirect: 'manual', // an expired sign-in answers with a redirect to the sign-in page
      cache: 'no-store',
      ...opts,
    });
  } catch {
    throw new ApiError('offline', 0, 'The server could not be reached');
  }
  if (res.type === 'opaqueredirect' || res.status === 401) throw new ApiError('signedOut', 401, 'Your sign-in expired');
  if (res.ok) return res;
  const data = await res.json().catch(() => ({}));
  const trouble: Trouble = res.status === 507 ? 'full' : res.status >= 500 || res.status === 429 ? 'offline' : 'refused';
  throw new ApiError(trouble, res.status, data.error ?? `The server answered ${res.status}`, data);
}

export const callJson = async <T>(method: string, path: string, body?: unknown): Promise<T> => (await call(method, path, body)).json();

const PART = 1024 * 1024;

/** Send an imported file in 1 MB parts; a dropped connection only repeats the part it was on. */
export async function uploadFile(id: string, blob: Blob) {
  const upload = 'u' + crypto.randomUUID();
  const parts = Math.max(1, Math.ceil(blob.size / PART));
  for (let n = 0; n < parts; n++) {
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await callJson<{ already?: boolean }>('PUT', `/files/${id}/parts/${n}?upload=${upload}`, blob.slice(n * PART, (n + 1) * PART));
        if (r.already) n = parts; // another computer finished it first
        break;
      } catch (err) {
        if (attempt >= 4 || !(err instanceof ApiError) || err.trouble !== 'offline') throw err;
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      }
    }
  }
  await call('POST', `/files/${id}/done`, { upload, parts, size: blob.size });
}
