// Paying an invoice with a transfer slip through its public link (POST /acc/public/:token/slip).
// Needs a running API (API_URL) on a disposable database with a receipts bucket, and a stand-in
// Slip2Go: SLIP2GO_SECRET_KEY set and SLIP2GO_URL pointing at a server whose next answer is set by
// POST <FAKE>/_next (see the stand-in used in the PR notes).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { judge, receiversOf, maskedMatches, nameMatches } from '../src/acc/slipcheck.js';

const API = process.env.API_URL || 'http://localhost:3999';
const FAKE = process.env.FAKE_SLIP2GO || 'http://localhost:9555';
const run = crypto.randomBytes(4).toString('hex');

function agent() {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(API + '/api' + path, {
      method, headers: { 'content-type': 'application/json', 'x-centel': '1', cookie }, body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, ...(await res.json().catch(() => ({}))) };
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b), put: (p, b) => call('PUT', p, b) };
}
const slip2go = (data, code = '200200') => fetch(`${FAKE}/_next`, { method: 'POST', body: JSON.stringify({ code, message: 'ok', data }) });
const slipData = (over = {}) => ({
  transRef: `T${run}${Math.random().toString(36).slice(2, 8)}`, amount: 1043, dateTime: new Date(Date.now() - 60000).toISOString(),
  receiver: { bank: { name: 'กสิกรไทย' }, account: { name: 'บจก. แคปคอร์ท', bank: { account: 'xxx-x-x6789-x' } } },
  ...over,
});
const jpg = Buffer.from('fake-jpeg').toString('base64');

test('judge: amount, receiver and date', () => {
  const rcv = receiversOf({ name: 'บริษัท แคปคอร์ท จำกัด', settings: { banks: [{ bank: 'กสิกรไทย', number: '123-4-56789-0' }], promptpay: { id: '0812345678' } } });
  const doc = { total: 1043, wht: 0, date: '2026-12-01' };
  const slip = (o = {}) => ({ transRef: 'X1', amount: 1043, date: '2026-12-02T10:15:00+07:00', receiver: { name: 'บจก. แคปคอร์ท', account: 'xxx-x-x6789-x', bank: 'KBANK' }, ...o });
  const now = Date.parse('2026-12-03T00:00:00Z');
  assert.equal(judge(slip(), doc, rcv, { nowMs: now }).status, 'approved');
  assert.equal(judge(slip({ amount: 1000 }), doc, rcv, { nowMs: now }).reason, 'amount_mismatch');
  assert.equal(judge(slip({ receiver: { name: 'x', account: 'xxx-x-x9999-x' } }), doc, rcv, { nowMs: now }).reason, 'receiver_mismatch');
  assert.equal(judge(slip({ receiver: { name: '', proxy: 'xxx-xxx-5678' } }), doc, rcv, { nowMs: now }).status, 'approved');
  assert.equal(judge(slip({ date: '2026-11-30T10:00:00+07:00' }), doc, rcv, { nowMs: now }).reason, 'before_doc');
  assert.equal(judge(slip({ transRef: '' }), doc, rcv, { nowMs: now }).reason, 'unreadable');
  // WHT: the customer transfers the total less tax withheld.
  assert.equal(judge(slip({ amount: 1013 }), { ...doc, wht: 30 }, rcv, { nowMs: now }).status, 'approved');
  assert.ok(maskedMatches('xxx-x-x6789-x', '1234567890'));
  assert.ok(!maskedMatches('xxx-x-x6788-x', '1234567890'));
  assert.ok(nameMatches('บจก. แคปคอร์ท', 'บริษัท แคปคอร์ท จำกัด'));
  // Paid by PromptPay into a bank account that is not listed: the bank's account name is ours.
  const kb = receiversOf({ name: 'บริษัท เค แอนด์ บี เทค อินโนเวชั่น กรุ๊ป จำกัด', settings: { banks: [{ bank: 'กสิกรไทย', number: '123-4-56789-0' }], promptpay: { id: '0505567009017' } } });
  assert.equal(judge(slip({ receiver: { name: 'บจก. เค แอนด์ บี เทค อินโนเวชั่น กรุ๊ป', account: 'xxx-x-x1111-x' } }), doc, kb, { nowMs: now }).status, 'approved');
  assert.equal(judge(slip({ receiver: { name: 'บจก. เค แอนด์ บี เทค', proxy: 'xxxxxxxxx9017' } }), doc, kb, { nowMs: now }).status, 'approved');
  assert.equal(judge(slip({ receiver: { name: 'นาย เค ใจดี', account: 'xxx-x-x1111-x' } }), doc, kb, { nowMs: now }).reason, 'receiver_mismatch');
  assert.ok(nameMatches('K & B TECH INNOVATION GROUP CO., LTD.', 'K&B Tech Innovation Group Co., Ltd.') || nameMatches('K B TECH INNOVATION', 'K & B Tech Innovation Group Co., Ltd.'));
  assert.ok(nameMatches('นาย ฐิติวุฒิ จ', 'ฐิติวุฒิ จามรมาน'));
  assert.ok(!nameMatches('เค', 'เค แอนด์ บี'));
});

const A = agent();
let P, iv, token, customer;

test('a matching slip issues the receipt and marks the invoice paid', async () => {
  await A.post('/auth/register', { email: `slippay${run}@t.dev`, password: 'password-a', name: 'A' });
  const id = (await A.post('/acc/businesses', { name: 'บริษัท แคปคอร์ท จำกัด', vat_registered: true })).id;
  P = `/acc/b/${id}`;
  await A.put(P, { settings: { banks: [{ kind: 'bank', bank: 'กสิกรไทย', number: '123-4-56789-0', name: 'บจก. แคปคอร์ท' }] } });
  customer = (await A.post(`${P}/contacts`, { name: 'WelcomeDink', kind: 'customer' })).contact;
  iv = (await A.post(`${P}/docs`, {
    type: 'IV', date: '2026-12-01', due_date: '2026-12-08', contact_id: customer.id, price_mode: 'incl', vat_rate: 7,
    lines: [{ name: 'แพ็กเกจเว็บรายเดือน', qty: 1, price: 990 }, { name: 'ค่าตรวจสลิป', qty: 106, price: 0.5 }],
  })).doc;
  assert.equal(Number(iv.total), 1043);
  token = (await A.post(`${P}/docs/${iv.id}/share`)).token;
  let pub = await A.get(`/acc/public/${token}`);
  assert.equal(pub.doc.slip.open, true);
  assert.equal(pub.doc.slip.due, 1043);

  // Wrong amount: kept on the invoice, nothing issued.
  await slip2go(slipData({ amount: 1000 }));
  let r = await A.post(`/acc/public/${token}/slip`, { mediaType: 'image/jpeg', data: jpg, name: 'a.jpg', via: 'capcourt' });
  assert.equal(r.status, 'mismatch');
  assert.equal(r.reason, 'amount_mismatch');
  assert.equal(r.receipt, null);

  const good = slipData();
  await slip2go(good);
  r = await A.post(`/acc/public/${token}/slip`, { mediaType: 'image/jpeg', data: jpg, name: 'b.jpg' });
  assert.equal(r.status, 'approved', r.message);
  assert.match(r.receipt.number, /^RE/);
  assert.match(r.receipt.url, /doc\.html\?t=/);

  const got = await A.get(`${P}/docs/${iv.id}`);
  assert.equal(got.doc.status, 'paid');
  assert.equal(got.doc.slip_checks.length, 2);
  assert.equal(got.doc.slip_checks[0].via, 'capcourt');
  assert.ok(got.doc.slip_checks[1].url);
  const re = (await A.get(`${P}/docs/${got.children[0].id}`)).doc;
  assert.equal(re.type, 'RE');
  assert.equal(re.date, new Date(Date.now() + 7 * 3600e3 - 60000).toISOString().slice(0, 10));
  assert.equal(re.pay.ref, good.transRef);
  assert.equal(re.pay.account, '11200');
  assert.equal(re.pay.slips.length, 1);
  assert.equal(re.tax_invoice, true);

  pub = await A.get(`/acc/public/${token}`);
  assert.equal(pub.doc.slip.open, false);
  assert.equal(pub.doc.slip.last.receipt, re.number);
  // Paid: no more slips.
  assert.equal((await A.post(`/acc/public/${token}/slip`, { mediaType: 'image/jpeg', data: jpg })).error, 'already_received');

  // The same transfer on another invoice is a duplicate.
  const iv2 = (await A.post(`${P}/docs`, { type: 'IV', date: '2026-12-01', contact_id: customer.id, price_mode: 'incl', vat_rate: 7, lines: [{ name: 'x', qty: 1, price: 1043 }] })).doc;
  const t2 = (await A.post(`${P}/docs/${iv2.id}/share`)).token;
  await slip2go(good);
  r = await A.post(`/acc/public/${t2}/slip`, { mediaType: 'image/jpeg', data: jpg });
  assert.equal(r.status, 'duplicate');
  assert.equal((await A.get(`${P}/docs/${iv2.id}`)).doc.status, 'open');
});

test('Slip2Go says no: the slip waits for the business', async () => {
  const iv3 = (await A.post(`${P}/docs`, { type: 'IV', date: '2026-12-01', contact_id: customer.id, price_mode: 'incl', vat_rate: 7, lines: [{ name: 'y', qty: 1, price: 500 }] })).doc;
  const t3 = (await A.post(`${P}/docs/${iv3.id}/share`)).token;
  await fetch(`${FAKE}/_next`, { method: 'POST', body: JSON.stringify({ code: '200404', message: 'not found' }) });
  const r = await A.post(`/acc/public/${t3}/slip`, { mediaType: 'image/jpeg', data: jpg });
  assert.equal(r.status, 'error');
  assert.match(r.message, /ไม่พบสลิป/);
  assert.equal((await A.post(`/acc/public/${t3}/slip`, { mediaType: 'text/plain', data: 'eA==' })).error, 'bad_file');
  assert.equal((await A.post('/acc/public/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx/slip', { mediaType: 'image/jpeg', data: jpg })).status, 404);
});
