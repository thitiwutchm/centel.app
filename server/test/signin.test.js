// "Sign in with Centel" for other sites (UHOME at realestate.centel.app): scope=profile
// gives name and email from /api/oauth/userinfo, and nothing else.
// Needs a running API (API_URL) like mcp.test.js, started with PUBLIC_URL = API_URL.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const API = process.env.API_URL || 'http://localhost:3999';
const run = crypto.randomBytes(4).toString('hex');
const REDIRECT = 'https://realestate.example/auth/callback';
const AI_REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const form = (o) => new URLSearchParams(o).toString();

function agent() {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(API + '/api' + path, {
      method, headers: { 'content-type': 'application/json', 'x-centel': '1', cookie },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, ...(await res.json().catch(() => ({}))) };
  };
  call.cookie = () => cookie;
  return call;
}
const A = agent();

const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
};
const register = async (body) => (await fetch(`${API}/api/oauth/register`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
})).json();
const tok = (body) => fetch(`${API}/api/oauth/token`, {
  method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form(body),
});
const userinfo = (token) => fetch(`${API}/api/oauth/userinfo`, { headers: { authorization: `Bearer ${token}` } });
const authorizeQuery = (client, p, extra = {}) => form({
  response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: p.challenge,
  code_challenge_method: 'S256', state: 'st', ...extra,
});

let site;

test('signin: discovery lists the userinfo endpoint', async () => {
  const as = await (await fetch(`${API}/.well-known/oauth-authorization-server`)).json();
  assert.equal(as.userinfo_endpoint, `${API}/api/oauth/userinfo`);
});

test('signin: consent says name and email only; approving gives a profile token', async () => {
  site = await register({ client_name: 'UHOME ที่ดิน', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'client_secret_post', grant_types: ['authorization_code'] });
  assert.ok(site.client_secret);
  await A('POST', '/auth/register', { email: `s${run}@t.dev`, password: 'password-s', name: 'Es', nickname: 'es' });

  const p = pkce();
  let res = await fetch(`${API}/api/oauth/authorize?${authorizeQuery(site, p, { scope: 'profile' })}`, { headers: { cookie: A.cookie() } });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /เข้าสู่ระบบ UHOME ที่ดิน ด้วยบัญชี Centel/);
  assert.match(html, /ชื่อและอีเมล/);
  assert.doesNotMatch(html, /รายรับรายจ่าย หมวดหมู่/);
  assert.match(html, /name="scope" value="profile"/);
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)[1];

  res = await fetch(`${API}/api/oauth/authorize`, {
    method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: A.cookie() },
    body: form({ client_id: site.client_id, redirect_uri: REDIRECT, code_challenge: p.challenge, code_challenge_method: 'S256',
      response_type: 'code', state: 'st', scope: 'profile', csrf, decision: 'allow' }),
  });
  assert.equal(res.status, 302);
  const code = new URL(res.headers.get('location')).searchParams.get('code');

  // A confidential client must send its secret.
  res = await tok({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: site.client_id, code_verifier: p.verifier });
  assert.equal(res.status, 401);
  const fresh = pkce();
  res = await fetch(`${API}/api/oauth/authorize?${authorizeQuery(site, fresh, { scope: 'profile' })}`, { headers: { cookie: A.cookie() }, redirect: 'manual' });
  // Approved before: straight back with a code, no second tap.
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get('location'));
  assert.equal(loc.origin + loc.pathname, REDIRECT);
  assert.equal(loc.searchParams.get('state'), 'st');
  res = await tok({ grant_type: 'authorization_code', code: loc.searchParams.get('code'), redirect_uri: REDIRECT,
    client_id: site.client_id, client_secret: site.client_secret, code_verifier: fresh.verifier });
  assert.equal(res.status, 200);
  const t = await res.json();
  assert.equal(t.scope, 'profile');

  res = await userinfo(t.access_token);
  assert.equal(res.status, 200);
  const me = await res.json();
  assert.deepEqual(Object.keys(me).sort(), ['email', 'email_verified', 'name', 'sub']);
  assert.equal(me.email, `s${run}@t.dev`);
  assert.equal(me.name, 'Es');
  assert.equal(me.email_verified, false);

  // A profile token cannot reach the person's data through MCP.
  res = await fetch(`${API}/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${t.access_token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal(res.status, 403);
  assert.match(res.headers.get('www-authenticate'), /insufficient_scope/);

  // Revoked tokens stop working.
  await fetch(`${API}/api/oauth/revoke`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form({ token: t.access_token }) });
  assert.equal((await userinfo(t.access_token)).status, 401);
  assert.equal((await userinfo('nope')).status, 401);
});

test('signin: an AI app token cannot read userinfo; no scope still means the AI consent', async () => {
  const ai = await register({ client_name: 'Claude', redirect_uris: [AI_REDIRECT], token_endpoint_auth_method: 'none' });
  const p = pkce();
  const q = form({ response_type: 'code', client_id: ai.client_id, redirect_uri: AI_REDIRECT, code_challenge: p.challenge, code_challenge_method: 'S256', state: 's' });
  let res = await fetch(`${API}/api/oauth/authorize?${q}`, { headers: { cookie: A.cookie() } });
  const html = await res.text();
  assert.match(html, /อนุญาตให้ Claude ใช้ Centel/);
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)[1];
  res = await fetch(`${API}/api/oauth/authorize`, {
    method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: A.cookie() },
    body: form({ client_id: ai.client_id, redirect_uri: AI_REDIRECT, code_challenge: p.challenge, code_challenge_method: 'S256', response_type: 'code', state: 's', csrf, decision: 'allow' }),
  });
  const code = new URL(res.headers.get('location')).searchParams.get('code');
  const t = await (await tok({ grant_type: 'authorization_code', code, redirect_uri: AI_REDIRECT, client_id: ai.client_id, code_verifier: p.verifier })).json();
  assert.match(t.scope, /centel\.read/);
  assert.equal((await userinfo(t.access_token)).status, 403);
});

test('signin: mixing profile with data scopes is not a profile-only sign-in', async () => {
  const p = pkce();
  const res = await fetch(`${API}/api/oauth/authorize?${authorizeQuery(site, p, { scope: 'profile centel.read' })}`, { headers: { cookie: A.cookie() } });
  const html = await res.text();
  assert.doesNotMatch(html, /name="scope" value="profile"/);
  assert.match(html, /อนุญาตให้ UHOME ที่ดิน ใช้ Centel/);
});

test('signin: prompt=login lets the person keep this account or sign in with another', async () => {
  // A approved UHOME in the consent test above, so without prompt it goes straight back.
  const p = pkce();
  let res = await fetch(`${API}/api/oauth/authorize?${authorizeQuery(site, p, { scope: 'profile', prompt: 'login' })}`, { headers: { cookie: A.cookie() } });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /เลือกบัญชี Centel/);
  assert.match(html, new RegExp(`s${run}@t\\.dev`));
  const keep = /<a class="btn ok" href="([^"]+)">ใช้บัญชีนี้ต่อ/.exec(html)[1].replaceAll('&amp;', '&');
  assert.ok(keep.startsWith('/api/oauth/authorize?') && !keep.includes('prompt='));
  assert.match(html, /const next="\/api\/oauth\/authorize\?[^"]*"/);

  // "Keep this account" goes back with a code, as before.
  res = await fetch(API + keep, { headers: { cookie: A.cookie() }, redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.ok(new URL(res.headers.get('location')).searchParams.get('code'));

  // Signing in as someone else replaces the session; the same URL then asks B to consent.
  const B = agent();
  await B('POST', '/auth/register', { email: `b${run}@t.dev`, password: 'password-b', name: 'Bee', nickname: 'bee' });
  const A2 = agent();
  await A2('POST', '/auth/login', { email: `s${run}@t.dev`, password: 'password-s' });
  const switched = await A2('POST', '/auth/login', { email: `b${run}@t.dev`, password: 'password-b' });
  assert.equal(switched.status, 200);
  res = await fetch(API + keep, { headers: { cookie: A2.cookie() } });
  assert.match(await res.text(), new RegExp(`Bee · b${run}@t\\.dev`));
});

test('signin: signed out, the sign-in page continues without prompt; AI apps ignore prompt', async () => {
  const p = pkce();
  let res = await fetch(`${API}/api/oauth/authorize?${authorizeQuery(site, p, { scope: 'profile', prompt: 'select_account' })}`);
  const html = await res.text();
  assert.match(html, /เข้าสู่ระบบ Centel/);
  assert.doesNotMatch(html, /เลือกบัญชี/);
  const next = JSON.parse(/const next=("[^"]*")/.exec(html)[1]);
  assert.ok(next.startsWith('/api/oauth/authorize?') && !next.includes('prompt'));

  res = await fetch(`${API}/api/oauth/authorize?${authorizeQuery(site, p, { scope: 'profile centel.read', prompt: 'login' })}`, { headers: { cookie: A.cookie() } });
  assert.match(await res.text(), /อนุญาตให้ UHOME ที่ดิน ใช้ Centel/);
});
