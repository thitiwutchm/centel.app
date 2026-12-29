// ติดเงิน collection rounds: close a round of what a person owes me, their round page and CSV.
// Needs a running API (API_URL) on a disposable database.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { roundRef, roundView, snapItem, roundCsv } from '../src/iouRounds.js';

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
const pub = async (path) => {
  const res = await fetch(`${API}/api/iou-public/${path}`);
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
};

test('round helpers', () => {
  assert.equal(roundRef('nan', 3), 'NAN-03');
  assert.equal(roundRef("P'Nan", 12), 'PNAN-12');
  assert.equal(roundRef('น่าน', 1), 'IOU-01');
  const s = snapItem({ id: 'a', kind: 'advance', amount: 200, date: '2026-12-03', repaid: [{ amount: 50 }], fx: { cur: 'CNY', amt: 40, rate: 5 }, card: { name: 'KTC', cutDay: 25, dueDay: 10 } });
  assert.deepEqual(s, { id: 'a', date: '2026-12-03', note: 'สำรองจ่าย', kind: 'advance', amount: 200, left: 150, fx: { cur: 'CNY', amt: 30, rate: 5 }, card: { name: 'KTC' }, cut: '2026-12-25', cardDue: '2027-01-10' });
  const r = { id: 'r1', no: 1, ref: 'NAN-01', person: 'Nan', status: 'open', due: '2026-12-31', created_at: '2026-12-29T01:00:00Z', items: [s, { id: 'b', date: '2026-12-04', note: 'ข้าว', kind: 'loan', amount: 100, left: 100 }] };
  // b paid off since, a half paid.
  const v = roundView(r, [
    { id: 'a', amount: 200, repaid: [{ amount: 50 }, { amount: 75, date: '2026-12-30' }], round_id: 'r1' },
    { id: 'b', amount: 100, repaid: [{ amount: 100, date: '2026-12-30' }], round_id: 'r1' },
  ], '2027-01-02');
  assert.equal(v.total, 250);
  assert.equal(v.left, 75);
  assert.equal(v.paid, 175);
  assert.equal(v.status, 'partial');
  assert.equal(v.overdue, true);
  assert.equal(v.items[0].fx.left, 15);
  assert.equal(v.items[1].paidOn, '2026-12-30');
  assert.equal(v.from, '2026-12-03');
  // Deleted from the app: nothing left on it.
  const gone = roundView(r, [], '2026-12-29');
  assert.equal(gone.status, 'paid');
  assert.ok(gone.items.every((x) => x.removed));
  const csv = roundCsv(v, 'บุ๊ค');
  assert.ok(csv.startsWith('\ufeffเลขอ้างอิง,'));
  assert.ok(csv.includes('NAN-01,1,2026-12-03,สำรองจ่าย,สำรองจ่าย,KTC,150.00,CNY,30.00,75.00,75.00,จ่ายบางส่วน'));
  // Spreadsheet formulas are not let through.
  assert.ok(roundCsv({ ...v, items: [{ ...v.items[1], note: '=HYPERLINK("x")' }] }, 'b').includes(`"'=HYPERLINK(""x"")"`));
});

test('close rounds, round pages, CSV, edit and void', async () => {
  const A = agent(), B = agent();
  await A.post('/auth/register', { email: `ra${run}@t.dev`, password: 'password-a', name: 'Book Owner', nickname: 'บุ๊ค' });
  await B.post('/auth/register', { email: `rb${run}@t.dev`, password: 'password-b', name: 'Other' });
  const i1 = crypto.randomUUID(), i2 = crypto.randomUUID(), i3 = crypto.randomUUID();
  await A.put(`/ious/${i1}`, { dir: 'owed', kind: 'advance', person: 'Nan', amount: 1200, date: '2026-12-03', note: 'ตั๋ว' });
  await A.put(`/ious/${i2}`, { dir: 'owed', kind: 'loan', person: 'nan ', amount: 300, date: '2026-12-10', note: 'ข้าว' });
  await A.put(`/ious/${crypto.randomUUID()}`, { dir: 'owe', kind: 'loan', person: 'Nan', amount: 999, date: '2026-12-01', note: 'secret-owe' });
  const s = (await A.post('/iou-shares', { person: 'Nan', slug: 'nan', promptpay: '0812345678' })).share;

  // Nothing billed yet: everything is waiting for a round.
  let p = await pub(s.token);
  assert.deepEqual(p.rounds, []);
  assert.deepEqual(p.unbilled, { count: 2, total: 1500 });

  // Someone else can't close my rounds or see them.
  assert.equal((await B.post('/iou-rounds', { person: 'Nan' })).status, 400);
  assert.equal((await A.post('/iou-rounds', { person: 'Nan', ids: [crypto.randomUUID()] })).status, 400);
  assert.equal((await A.post('/iou-rounds', { person: 'Nan', due: '31/12' })).status, 400);

  const r1 = (await A.post('/iou-rounds', { person: 'Nan', due: '2026-12-31', note: 'รอบแรกจ้า' })).round;
  assert.equal(r1.no, 1);
  assert.equal(r1.ref, 'NAN-01');
  assert.equal(r1.total, 1500);
  assert.equal(r1.status, 'open');
  assert.equal(r1.count, 2);
  // Everything is in a round now.
  assert.equal((await A.post('/iou-rounds', { person: 'Nan' })).status, 400);
  const boot = await A.get('/bootstrap');
  if (boot.ious) assert.equal(boot.ious.find((o) => o.id === i1).roundId, r1.id);
  // Editing an item keeps it in its round.
  await A.put(`/ious/${i2}`, { dir: 'owed', kind: 'loan', person: 'Nan', amount: 300, date: '2026-12-10', note: 'ข้าวมันไก่' });

  // A later item waits for the next round.
  await A.put(`/ious/${i3}`, { dir: 'owed', kind: 'advance', person: 'Nan', amount: 80, date: '2026-12-20', note: 'กาแฟ' });
  p = await pub(s.token);
  assert.equal(p.rounds.length, 1);
  assert.equal(p.rounds[0].items, undefined);
  assert.deepEqual(p.unbilled, { count: 1, total: 80 });
  assert.equal(p.items.find((x) => x.id === i1).round, 1);

  // Their round page, no sign-in.
  let rp = await pub(`${s.token}/rounds/1`);
  assert.equal(rp.status, 200);
  assert.equal(rp.owner.name, 'บุ๊ค');
  assert.equal(rp.round.ref, 'NAN-01');
  assert.equal(rp.round.note, 'รอบแรกจ้า');
  assert.equal(rp.round.due, '2026-12-31');
  assert.equal(rp.round.id, undefined);
  assert.equal(rp.promptpay, '0812345678');
  assert.deepEqual(rp.round.items.map((x) => x.note), ['ตั๋ว', 'ข้าว']); // as billed
  assert.ok(!JSON.stringify(rp).includes('secret-owe'));
  assert.equal((await pub(`${s.token}/rounds/2`)).status, 404);
  assert.equal((await pub(`${'x'.repeat(13)}/rounds/1`)).status, 404);

  // Paid back one item: the round is part paid; both: paid.
  await A.post('/iou-pay', { ids: [i2], date: '2026-12-29' });
  assert.equal((await pub(`${s.token}/rounds/1`)).round.status, 'partial');
  await A.post('/iou-pay', { ids: [i1], date: '2026-12-30' });
  rp = await pub(`${s.token}/rounds/1`);
  assert.equal(rp.round.status, 'paid');
  assert.equal(rp.round.paidOn, '2026-12-30');
  assert.equal(rp.round.left, 0);

  // Spreadsheet for their books.
  const csv = await fetch(`${API}/api/iou-public/${s.token}/rounds/1.csv`);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.match(csv.headers.get('content-disposition'), /NAN-01\.csv/);
  const text = await csv.text();
  assert.ok(text.includes('NAN-01,1,2026-12-03,ตั๋ว'));
  assert.ok(text.includes('จ่ายแล้ว'));

  // Round 2, then change its date and note, then cancel it: its item is free again and the number is not reused.
  const r2 = (await A.post('/iou-rounds', { person: 'Nan', ids: [i3] })).round;
  assert.equal(r2.no, 2);
  assert.equal(r2.due, undefined);
  const e = (await A.put(`/iou-rounds/${r2.id}`, { due: '2027-01-15', note: 'ค่ากาแฟ' })).round;
  assert.equal(e.due, '2027-01-15');
  assert.equal(e.note, 'ค่ากาแฟ');
  assert.equal((await A.put(`/iou-rounds/${r2.id}`, { note: '' })).round.due, '2027-01-15');
  assert.equal((await B.put(`/iou-rounds/${r2.id}`, { note: 'x' })).status, 404);
  assert.equal((await B.post(`/iou-rounds/${r2.id}/void`)).status, 404);
  assert.equal((await A.post(`/iou-rounds/${r2.id}/void`)).round.status, 'void');
  p = await pub(s.token);
  assert.deepEqual(p.rounds.map((r) => r.no), [1]);
  assert.deepEqual(p.unbilled, { count: 1, total: 80 });
  assert.equal((await pub(`${s.token}/rounds/2`)).round.status, 'void');
  assert.equal((await A.post('/iou-rounds', { person: 'Nan' })).round.no, 3);
  const mine = (await A.get('/iou-rounds?person=nan')).rounds;
  assert.deepEqual(mine.map((r) => [r.no, r.status]), [[3, 'open'], [2, 'void'], [1, 'paid']]);
  assert.deepEqual((await B.get('/iou-rounds?person=nan')).rounds, []);

  // A new link token: old round pages stop too.
  const renewed = (await A.post('/iou-shares', { person: 'Nan', renew: true })).share;
  assert.equal((await pub(`${s.token}/rounds/1`)).status, 404);
  assert.equal((await pub(`${renewed.token}/rounds/1`)).status, 200);
});
