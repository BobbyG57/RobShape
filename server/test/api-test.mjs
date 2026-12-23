// The server's API against a real local Workers runtime (wrangler dev, nothing leaves this computer): sign-in,
// revisions, locks, imported files and clean-up. Run: npm test (in server/)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const here = fileURLToPath(new URL('..', import.meta.url));
mkdirSync(join(here, '../dist'), { recursive: true });
const state = mkdtempSync(join(tmpdir(), 'robshape-test-'));
const children = [];

async function start(port, vars) {
  const args = ['wrangler', 'dev', '--port', String(port), '--persist-to', join(state, String(port)), '--inspector-port', '0', '--show-interactive-dev-session=false'];
  for (const [k, v] of Object.entries(vars)) args.push('--var', `${k}:${v}`);
  const p = spawn('npx', args, { cwd: here, env: { ...process.env, CLOUDFLARE_INCLUDE_PROCESS_ENV: 'false', WRANGLER_SEND_METRICS: 'false' }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(p);
  let log = '';
  p.stdout.on('data', (d) => (log += d));
  p.stderr.on('data', (d) => (log += d));
  for (let i = 0; i < 120; i++) {
    if (await fetch(`http://localhost:${port}/api/me`).then(() => true, () => false)) return `http://localhost:${port}/api`;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('wrangler dev did not start:\n' + log);
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
let dev, prod, sign, otherSign;

const as = (user) => async (method, path, body, extra = {}) => {
  const raw = body instanceof Uint8Array;
  const res = await fetch(dev + path, { method, headers: { 'x-robshape': '1', 'x-dev-user': user, ...extra }, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) });
  const type = res.headers.get('content-type') ?? '';
  return { status: res.status, rev: Number(res.headers.get('x-rev')), body: type.includes('json') ? await res.json() : new Uint8Array(await res.arrayBuffer()) };
};
const a = as('a@example.com');
const b = as('b@example.com');
const bytes = (n, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed * 17 + (i >> 8)) & 255);
const meta = (id, name = id) => ({ id, name, folder: null, created: 1, modified: 1 });
const put = (who, id, base, data, session = 's1', kind = 'doc', device = 'd1') => who('PUT', `/docs/${id}/${kind}?base=${base}&session=${session}&device=${device}`, data);
async function upload(who, id, data, up = 'u1') {
  const parts = Math.ceil(data.length / 1048576);
  for (let n = 0; n < parts; n++) assert.equal((await who('PUT', `/files/${id}/parts/${n}?upload=${up}`, data.slice(n * 1048576, (n + 1) * 1048576))).status, 200);
  return who('POST', `/files/${id}/done`, { upload: up, parts, size: data.length });
}

test('sign-in: only a valid token for this app gets in', async () => {
  const get = (token) => fetch(prod + '/me', { headers: { ...(token ? { 'cf-access-jwt-assertion': token } : {}), 'x-dev-user': 'evil@example.com', 'x-user': 'evil@example.com' } });
  assert.equal((await get()).status, 401);
  assert.equal((await get('nonsense')).status, 401);
  assert.equal((await get(await sign({ aud: 'another-app' }))).status, 401);
  assert.equal((await get(await sign({ iss: 'http://elsewhere' }))).status, 401);
  assert.equal((await get(await sign({ exp: 1000 }))).status, 401);
  assert.equal((await get(await otherSign({}))).status, 401);
  const ok = await get(await sign({}));
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).email, 'rob@example.com');
});
test('changes need the app header', async () => {
  assert.equal((await a('POST', '/library', {}, { 'x-robshape': '0' })).status, 403);
});
test('save, read back, large content', async () => {
  await a('POST', '/library', { docs: [meta('doc1')], folders: [{ id: 'f1', name: 'F', parent: null }] });
  assert.equal((await b('GET', '/library?since=0')).body.docs.length, 0, 'not listed before its content arrives');
  const data = bytes(3_300_000);
  assert.equal((await put(a, 'doc1', 0, data)).body.rev, 1);
  const back = await b('GET', '/docs/doc1/doc');
  assert.equal(back.rev, 1);
  assert.deepEqual(back.body, data);
  const small = bytes(10);
  assert.equal((await put(a, 'doc1', 1, small)).body.rev, 2);
  assert.deepEqual((await b('GET', '/docs/doc1/doc')).body, small, 'no leftovers of the longer content');
  const lib = (await b('GET', '/library?since=0')).body;
  assert.equal(lib.docs[0].rev, 2);
  assert.equal(lib.folders.length, 1);
  assert.equal((await b('GET', `/library?since=${lib.seq}`)).body.docs.length, 0, 'nothing new');
});
test('a save from an old revision is refused; a repeated save whose reply got lost is not', async () => {
  assert.equal((await put(b, 'doc1', 1, bytes(5), 's2', 'doc', 'd2')).status, 409);
  assert.equal((await put(a, 'doc1', 1, bytes(5), 's1', 'doc', 'd1')).status, 200);
  assert.equal((await put(a, 'doc1', 1, bytes(5), 's1', 'doc', 'd1')).status, 409, 'two behind');
});
test('one editor at a time', async () => {
  const lock = (who, session, device, more = {}) => who('POST', '/docs/doc1/lock', { session, device, label: 'Chrome on Mac', ...more });
  assert.equal((await lock(a, 's1', 'd1')).body.held, true);
  const refused = (await lock(b, 's2', 'd2', { takeOver: true, opening: true })).body;
  assert.equal(refused.held, false);
  assert.equal(refused.by.user, 'a@example.com');
  assert.equal((await put(b, 'doc1', 3, bytes(6), 's2')).status, 423);
  assert.equal((await put(a, 'doc1', 3, bytes(6), 's1')).status, 200);
  // the same person on another computer has to ask
  assert.equal((await lock(a, 's3', 'd3', { opening: true })).body.held, false);
  assert.equal((await lock(a, 's3', 'd3', { takeOver: true })).body.held, true);
  assert.equal((await put(a, 'doc1', 4, bytes(6), 's1')).status, 423);
  // a stranger's unlock does nothing, the holder's frees it
  await b('POST', '/docs/doc1/unlock', { session: 's2' });
  assert.equal((await lock(b, 's2', 'd2')).body.held, false);
  await a('POST', '/docs/doc1/unlock', { session: 's3' });
  assert.equal((await lock(b, 's2', 'd2')).body.held, true);
  await b('POST', '/docs/doc1/unlock', { session: 's2' });
});
test('imported files: parts, missing parts, sharing, clean-up', async () => {
  assert.deepEqual((await a('POST', '/docs/doc1/files', { files: ['imp1'] })).body.missing, ['imp1']);
  const data = bytes(2_500_000, 3);
  // half an upload from another computer must not mix in
  await b('PUT', '/files/imp1/parts/0?upload=other', bytes(1000, 9));
  assert.equal((await a('POST', '/files/imp1/done', { upload: 'other', parts: 3, size: data.length })).status, 409);
  assert.equal((await a('GET', '/files/imp1')).status, 404);
  assert.equal((await upload(a, 'imp1', data)).status, 200);
  assert.deepEqual((await b('GET', '/files/imp1')).body, data);
  await a('POST', '/library', { docs: [meta('doc2')] });
  await put(a, 'doc2', 0, bytes(5));
  assert.deepEqual((await a('POST', '/docs/doc2/files', { files: ['imp1'] })).body.missing, []);
  await a('POST', '/library', { goneDocs: ['doc1'] });
  assert.equal((await a('GET', '/files/imp1')).status, 200, 'doc2 still uses it');
  await a('POST', '/library', { goneDocs: ['doc2'] });
  assert.equal((await a('GET', '/files/imp1')).status, 404);
  const lib = (await b('GET', '/library?since=0')).body;
  assert.deepEqual(lib.goneDocs.sort(), ['doc1', 'doc2']);
  assert.equal((await put(b, 'doc1', 4, bytes(5))).status, 410, 'a deleted document stays deleted');
});
test('limits', async () => {
  assert.equal((await a('PUT', '/files/big/parts/0?upload=u', bytes(1048577))).status, 413);
  assert.equal((await a('PUT', '/files/a%2Fb/parts/0?upload=u', bytes(5))).status, 400);
  const me = (await a('GET', '/me')).body;
  assert.ok(me.used > 0 && me.limit === 5 * 1024 ** 3);
});

let failed = 0;
const jwks = createServer();
try {
  const [good, bad] = [await generateKeyPair('RS256'), await generateKeyPair('RS256')];
  const jwk = { ...(await exportJWK(good.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  jwks.on('request', (_q, r) => r.setHeader('content-type', 'application/json').end(JSON.stringify({ keys: [jwk] })));
  await new Promise((r) => jwks.listen(0, '127.0.0.1', r));
  const team = `http://127.0.0.1:${jwks.address().port}`;
  const signer = (key) => (c) =>
    new SignJWT({ email: 'Rob@example.com', aud: 'app', iss: team, exp: Math.floor(Date.now() / 1000) + 600, ...c }).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).sign(key);
  sign = signer(good.privateKey);
  otherSign = signer(bad.privateKey);
  dev = await start(8791, { DEV_USER: 'a@example.com' });
  prod = await start(8792, { TEAM_DOMAIN: team, POLICY_AUD: 'app', DEV_USER: '' });
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log('ok   ' + name);
    } catch (err) {
      failed++;
      console.log('FAIL ' + name + '\n' + err.stack);
    }
  }
} finally {
  jwks.close();
  for (const p of children) try { process.kill(-p.pid); } catch { /* already gone */ }
  await new Promise((r) => setTimeout(r, 500));
  rmSync(state, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
