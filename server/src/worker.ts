import { whoIs } from './auth';
import { fail, json, okId } from './http';
import type { FileStore } from './files';
import type { LibraryStore } from './library';

export { LibraryStore } from './library';
export { FileStore } from './files';

export interface Env {
  LIBRARY: DurableObjectNamespace<LibraryStore>;
  FILES: DurableObjectNamespace<FileStore>;
  /** https://<team>.cloudflareaccess.com */
  TEAM_DOMAIN?: string;
  /** the Access application's Audience tag */
  POLICY_AUD?: string;
  /** local development only, see auth.ts */
  DEV_USER?: string;
}

/**
 * The front door: checks who is calling, then passes the request on.
 *   /api/files/<id>...   one FileStore per imported file (large, never changes)
 *   everything else      the one LibraryStore (documents, folders, versions, locks)
 * The app's own files are served by Cloudflare without running this Worker.
 */
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return fail('Not found', 404);
    const who = await whoIs(req, env);
    if ('error' in who) return fail(who.error, who.status);
    // other websites can't add this header without asking first, and we never say yes
    if (req.method !== 'GET' && req.headers.get('x-robshape') !== '1') return fail('Not from the RobShape app', 403);

    const library = env.LIBRARY.getByName('main');
    const file = /^\/api\/files\/([^/]+)(?:\/(.+))?$/.exec(url.pathname);
    try {
      if (file) {
        const [, id, rest] = file;
        if (!okId(id)) return fail('Bad file id', 400);
        const store = env.FILES.getByName(id);
        if (req.method === 'POST' && rest === 'done') {
          const { upload, parts, size } = await req.json<{ upload: string; parts: number; size: number }>();
          if (!okId(upload) || !Number.isInteger(parts) || !Number.isInteger(size)) return fail('Bad upload', 400);
          const stored = await store.finish(upload, parts, size);
          if (stored == null) return fail('Some of the upload is missing', 409);
          await library.fileStored(id, stored);
          return json({ ok: true });
        }
        return await store.fetch(req);
      }
      const h = new Headers(req.headers);
      h.set('x-user', who.email); // always ours, whatever the caller sent
      return await library.fetch(new Request(req, { headers: h }));
    } catch (err) {
      console.error(err);
      return fail('The server had a problem', 500);
    }
  },
};
