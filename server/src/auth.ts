import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { Env } from './worker';

/**
 * Who is calling. Cloudflare Access signs people in before a request gets here and adds a signed token;
 * this checks the token really came from our Access team and was made for this app. No settings = nobody gets in.
 */

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);
let keys: { team: string; get: ReturnType<typeof createRemoteJWKSet> } | null = null;

export type Caller = { email: string } | { error: string; status: 401 | 503 };

export async function whoIs(req: Request, env: Env): Promise<Caller> {
  // `wrangler dev` on this computer only: DEV_USER in .dev.vars stands in for signing in
  if (env.DEV_USER && LOCAL.has(new URL(req.url).hostname)) return { email: (req.headers.get('x-dev-user') || env.DEV_USER).toLowerCase() };
  if (!env.TEAM_DOMAIN || !env.POLICY_AUD) return { error: 'Sign-in is not set up on the server (TEAM_DOMAIN and POLICY_AUD)', status: 503 };
  const token = req.headers.get('cf-access-jwt-assertion');
  if (!token) return { error: 'Not signed in', status: 401 };
  const team = env.TEAM_DOMAIN.replace(/\/+$/, '');
  if (keys?.team !== team) keys = { team, get: createRemoteJWKSet(new URL(`${team}/cdn-cgi/access/certs`)) };
  try {
    const { payload } = await jwtVerify(token, keys.get, { issuer: team, audience: env.POLICY_AUD });
    if (typeof payload.email !== 'string' || !payload.email) return { error: 'This sign-in has no email', status: 401 };
    return { email: payload.email.toLowerCase() };
  } catch {
    return { error: 'Sign-in expired or not valid', status: 401 };
  }
}
