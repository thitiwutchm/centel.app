// ติดเงิน share links: one secret link per person who owes me, readable without signing in.
// Needs a running API (API_URL) on a disposable database.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { cardDates, publicView, cleanSlug, newToken, cleanNote, cardIcons } from '../src/iouShare.js';

const API = process.env.API_URL || 'http://localhost:3999';
const run = crypto.randomBytes(4).toString('hex');

function agent() {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(API + '/api' + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-centel': '1', cookie },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const json = await res.json().catch(() => ({}));
    return { status: res.status, ...json };
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b), put: (p, b) => call('PUT', p, b), del: (p) => call('DELETE', p) };
}
const pub = async (token, q = '') => {
  const res = await fetch(`${API}/api/iou-public/${token}${q}`);
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
};

test('card cut-off and due dates', () => {
  // Spent on or before the cut day: this month's statement.
  assert.deepEqual(cardDates('2026-12-03', { cutDay: 25, dueDay: 10 }), { cut: '2026-12-25', cardDue: '2027-01-10' });
  assert.deepEqual(cardDates('2026-12-25', { cutDay: 25, dueDay: 10 }), { cut: '2026-12-25', cardDue: '2027-01-10' });
  // After the cut: next month's.
  assert.deepEqual(cardDates('2026-12-26', { cutDay: 25, dueDay: 10 }), { cut: '2027-01-25', cardDue: '2027-02-10' });
  // Due day after the cut day falls in the same month.
  assert.deepEqual(cardDates('2026-11-02', { cutDay: 5, dueDay: 20 }), { cut: '2026-11-05', cardDue: '2026-11-20' });
  // Short months clamp.
  assert.deepEqual(cardDates('2027-02-10', { cutDay: 31 }), { cut: '2027-02-28' });
  assert.equal(cardDates('2026-12-03', { name: 'x' }), null);
  assert.equal(cleanSlug("P'Nan น่าน"), 'pnan');
  assert.match(newToken(), /^[a-zA-Z0-9]{13}$/);
});

test('public view: soonest pay-by first, paid-off items kept for 60 days', () => {
  const v = publicView({ display_name: 'Book', nickname: 'บุ๊ค' }, { person: 'Nan', promptpay: null }, [
    { kind: 'advance', amount: 300, date: '2026-12-01', note: 'ค่าข้าว', repaid: [] },
    { kind: 'advance', amount: 1000, date: '2026-12-03', note: 'ตั๋ว', repaid: [{ date: '2026-12-05', amount: 400 }], card: { name: 'KTC', cutDay: 25, dueDay: 10 } },
    { kind: 'loan', amount: 200, date: '2026-12-02', due: '2026-12-20', repaid: [] },
    { kind: 'loan', amount: 50, date: '2026-10-01', repaid: [{ date: '2026-11-01', amount: 50 }] },
    { kind: 'loan', amount: 50, date: '2026-06-01', repaid: [{ date: '2026-07-01', amount: 50 }] },
  ], '2026-12-14');
  assert.equal(v.owner.name, 'บุ๊ค');
  assert.equal(v.total, 1100);
  assert.deepEqual(v.items.map((x) => x.payBy), ['2026-12-20', '2027-01-10', undefined]);
  assert.equal(v.items[1].left, 600);
  assert.equal(v.items[1].cut, '2026-12-25');
  assert.equal(v.nextPayBy, '2026-12-20');
  assert.equal(v.done.length, 1);
  assert.equal(v.note, null);
  const w = publicView({ display_name: 'Book' }, { person: 'Nan', note: 'โอนก่อน 30 นะ', note_at: '2026-12-20T03:00:00Z' }, [], '2026-12-20');
  assert.deepEqual(w.note, { text: 'โอนก่อน 30 นะ', at: '2026-12-20T03:00:00Z' });
  assert.equal(cleanNote('  a\n\n\n\nb  '), 'a\n\nb');
  assert.equal(cleanNote('   '), null);
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  assert.deepEqual(cardIcons(
    [{ card: { name: 'America Express', billId: 'b1' } }, { card: { name: 'KTC' } }, { card: { name: 'UOB' } }, {}],
    [{ id: 'b1', name: 'Amex', icon: png }, { id: 'b2', name: 'ktc', category: 'credit', icon: '🟦' }, { id: 'b3', name: 'x', icon: '<script>' }],
    [{ name: 'UOB', icon: '🟥' }]),
  { 'america express': png, ktc: '🟦', uob: '🟥' });
});

test('share links: owner only, secret token, renew and turn off', async () => {
  const A = agent(), B = agent();
  await A.post('/auth/register', { email: `sa${run}@t.dev`, password: 'password-a', name: 'Book Owner', nickname: 'บุ๊ค' });
  await B.post('/auth/register', { email: `sb${run}@t.dev`, password: 'password-b', name: 'Other' });
  const card = { name: 'KTC', cutDay: 25, dueDay: 10, junk: 'x' };
  const i1 = crypto.randomUUID();
  const r = await A.put(`/ious/${i1}`, { dir: 'owed', kind: 'advance', person: "P'Nan", amount: 1200, date: '2026-12-03', note: 'ตั๋วเครื่องบิน', card });
  assert.deepEqual(r.iou.card, { name: 'KTC', cutDay: 25, dueDay: 10 });
  await A.put(`/ious/${crypto.randomUUID()}`, { dir: 'owed', kind: 'loan', person: " p'nan ", amount: 300, date: '2026-12-10' });
  // Not shown: what I owe them, and other people.
  await A.put(`/ious/${crypto.randomUUID()}`, { dir: 'owe', kind: 'loan', person: "P'Nan", amount: 999, date: '2026-12-01', note: 'secret-owe' });
  await A.put(`/ious/${crypto.randomUUID()}`, { dir: 'owed', kind: 'loan', person: 'Ball', amount: 777, date: '2026-12-01', note: 'secret-ball' });

  assert.equal((await A.post('/iou-shares', { person: "P'Nan", promptpay: '123' })).status, 400);
  const s = (await A.post('/iou-shares', { person: "P'Nan", promptpay: '081-234-5678' })).share;
  assert.equal(s.slug, 'pnan');
  assert.equal(s.promptpay, '0812345678');
  assert.match(s.path, /^\/iou\/pnan-[a-zA-Z0-9]{13}$/);
  // Same person again keeps the same link.
  const again = (await A.post('/iou-shares', { person: 'p\'nan ', slug: 'nan' })).share;
  assert.equal(again.token, s.token);
  assert.equal(again.slug, 'nan');
  assert.equal(again.promptpay, '0812345678');

  // Anyone with the token, no sign-in.
  const p = await pub(s.token);
  assert.equal(p.status, 200);
  assert.equal(p.owner.name, 'บุ๊ค');
  assert.equal(p.total, 1500);
  assert.equal(p.items.length, 2);
  assert.equal(p.items[0].card.name, 'KTC');
  assert.equal(p.items[0].card.icon, undefined);
  // The card's picture from my credit card bill shows on their page.
  await A.put('/planner', { data: { bills: [{ id: 'bk', name: 'KTC', category: 'credit', icon: '🟩' }], records: {} }, baseRev: 0 });
  assert.equal((await pub(s.token, '?preview=1')).items[0].card.icon, '🟩');
  const body = JSON.stringify(p);
  for (const bad of ['secret-owe', 'secret-ball', '999', '777', `sa${run}`, 'Book Owner']) assert.ok(!body.includes(bad), bad);
  assert.equal(p.note, null);
  // A message to them, kept when other settings change, cleared when emptied.
  const withNote = (await A.post('/iou-shares', { person: "P'Nan", note: 'รอบนี้ขอก่อน 30 นะ' })).share;
  assert.equal(withNote.note, 'รอบนี้ขอก่อน 30 นะ');
  assert.ok(withNote.noteAt);
  assert.equal((await A.post('/iou-shares', { person: "P'Nan", slug: 'nan' })).share.note, 'รอบนี้ขอก่อน 30 นะ');
  assert.equal((await pub(s.token, '?preview=1')).note.text, 'รอบนี้ขอก่อน 30 นะ');
  const cleared = (await A.post('/iou-shares', { person: "P'Nan", note: '  ' })).share;
  assert.equal(cleared.note, '');
  assert.equal(cleared.noteAt, undefined);
  await pub(s.token, '?preview=1');
  assert.equal((await A.get('/iou-shares')).shares[0].views, 1);

  // Others can't see or change my links.
  assert.deepEqual((await B.get('/iou-shares')).shares, []);
  await B.del(`/iou-shares/${s.id}`);
  assert.equal((await pub(s.token)).status, 200);
  assert.equal((await pub('aaaaaaaaaaaaa')).status, 404);
  assert.equal((await pub('short')).status, 404);

  // A new token stops the old one at once.
  const renewed = (await A.post('/iou-shares', { person: "P'Nan", renew: true })).share;
  assert.notEqual(renewed.token, s.token);
  assert.equal(renewed.views, 0);
  assert.equal((await pub(s.token)).status, 404);
  assert.equal((await pub(renewed.token)).status, 200);

  // Turned off.
  assert.equal((await A.del(`/iou-shares/${renewed.id}`)).ok, true);
  assert.equal((await pub(renewed.token)).status, 404);
  // Needs sign-in to manage.
  const anon = await fetch(`${API}/api/iou-shares`);
  assert.equal(anon.status, 401);
});
