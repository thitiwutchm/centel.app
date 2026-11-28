// บิลรายเดือนถึงระบบของลูกค้า (src/acc/billing.js). The first tests need nothing; the end to end
// test needs a running API (API_URL) on a disposable database, like acc-capcourt.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { addMonths, cleanKey, cleanPlan, duePeriod, feedInvoice, hashKey, invoiceBody, lastDay, newKey } from '../src/acc/billing.js';
import { computeTotals } from '../src/acc/ledger.js';

test('keys are long, checked and stored only as a hash', () => {
  const k = newKey();
  assert.ok(cleanKey(k));
  assert.equal(cleanKey('cab_short'), null);
  assert.equal(cleanKey('ccb_' + k.slice(4)), null);
  assert.notEqual(hashKey(k), k);
  assert.equal(hashKey(k).length, 64);
});

test('plans are cleaned', () => {
  assert.equal(cleanPlan({ name: '', price: 1490 }, '2026-11-28'), null);
  assert.equal(cleanPlan({ name: 'x', price: 0 }, '2026-11-28'), null);
  const p = cleanPlan({ name: 'ค่าบริการระบบ', price: '1490' }, '2026-11-28');
  assert.deepEqual(p, { name: 'ค่าบริการระบบ', price: 1490, price_mode: 'incl', due_days: 7, timing: 'after', start: '2026-11', item_id: null });
  assert.equal(cleanPlan({ name: 'x', price: 1, due_days: 999, start: '2026-13' }, '2026-11-28').due_days, 60);
  assert.equal(cleanPlan({ name: 'x', price: 1, start: '2026-13' }, '2026-11-28').start, '2026-11');
});

test('the month due: after (like CapCourt) or before, never twice, never before the start', () => {
  const after = { timing: 'after', start: '2026-11' };
  assert.equal(duePeriod(after, '2026-11-28', null), null, 'October is before the start');
  assert.equal(duePeriod(after, '2026-12-01', null), '2026-11');
  assert.equal(duePeriod(after, '2026-12-15', '2026-11'), null, 'already issued');
  assert.equal(duePeriod(after, '2027-01-01', '2026-11'), '2026-12');
  const before = { timing: 'before', start: '2026-12' };
  assert.equal(duePeriod(before, '2026-11-28', null), null);
  assert.equal(duePeriod(before, '2026-12-01', null), '2026-12');
  assert.equal(addMonths('2026-01', -1), '2025-12');
  assert.equal(lastDay('2028-02'), '2028-02-29');
});

test('the invoice: 1,490 including VAT, due in 7 days, not a tax invoice', () => {
  const plan = cleanPlan({ name: 'ค่าบริการระบบจัดการหอพักรายเดือน', price: 1490 }, '2026-11-28');
  const body = invoiceBody(plan, '2026-11', { contactId: 'c', vatRegistered: true, today: '2026-12-01' });
  assert.equal(body.type, 'IV');
  assert.equal(body.tax_invoice, false);
  assert.equal(body.due_date, '2026-12-08');
  assert.equal(body.lines[0].name, 'ค่าบริการระบบจัดการหอพักรายเดือน 11/2026');
  assert.equal(body.notes, 'รอบบิล 2026-11-01 ถึง 2026-11-30');
  const t = computeTotals(body.lines, { priceMode: body.price_mode, vatRate: body.vat_rate });
  assert.equal(t.total, 1490);
  assert.equal(t.vat, 97.48);
});

test('what the customer system sees', () => {
  const d = {
    id: 'd1', number: 'IV2026120001', status: 'open', date: '2026-12-01', due_date: '2026-12-08', ext_source: 'billing', ext_id: 'l1:2026-11',
    total: 1490, vat: 97.48, vat_rate: 7, price_mode: 'incl', contact: { name: 'ทิพย์สิริ ลอจ์ด' }, public_token: 't'.repeat(32),
    lines: [{ name: 'ค่าบริการ 11/2026', qty: 1, amount: 1490 }], notes: 'n',
  };
  const open = feedInvoice(d, { seller: 'K&B' });
  assert.equal(open.status, 'issued');
  assert.equal(open.total, '1490.00');
  assert.equal(open.subtotal, '1392.52');
  assert.deepEqual(open.period, { start: '2026-11-01', end: '2026-11-30' });
  assert.ok(open.centel.url.endsWith(`doc.html?t=${'t'.repeat(32)}`));
  assert.equal(open.lines, undefined);
  const paid = feedInvoice({ ...d, status: 'paid' }, { seller: 'K&B', receipt: { number: 'RE2026120001', date: '2026-12-03', pay: { date: '2026-12-03' }, public_token: 'r'.repeat(32) }, detail: true });
  assert.equal(paid.status, 'paid');
  assert.equal(paid.paid_at, '2026-12-03T12:00:00+07:00');
  assert.equal(paid.centel.receipt, 'RE2026120001');
  assert.equal(paid.lines[0].amount, '1490.00');
  assert.equal(feedInvoice({ ...d, ext_source: null }, { seller: 'K&B' }).period, null);
});

/* ---------- End to end ---------- */

const API = process.env.API_URL;
const e2e = API ? test : test.skip;

function agent() {
  let cookie = '';
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(API + '/api' + path, { method, headers: { 'content-type': 'application/json', 'x-centel': '1', cookie, ...headers }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, ...(await res.json().catch(() => ({}))) };
  };
  return { get: (p, h) => call('GET', p, undefined, h), post: (p, b) => call('POST', p, b), put: (p, b) => call('PUT', p, b), del: (p, b) => call('DELETE', p, b) };
}

e2e('link a customer, issue the month once, the customer reads it and sees the receipt', async () => {
  const A = agent();
  const run = crypto.randomBytes(4).toString('hex');
  await A.post('/auth/register', { email: `bl${run}@t.dev`, password: 'password-a', name: 'A' });
  const biz = (await A.post('/acc/businesses', { name: 'เค แอนด์ บี เทค', vat_registered: true })).id;
  const P = `/acc/b/${biz}`;
  const c = (await A.post(`${P}/contacts`, { name: 'ทิพย์สิริ ลอจ์ด', kind: 'customer' })).contact;
  const other = (await A.post(`${P}/contacts`, { name: 'ลูกค้าอื่น', kind: 'customer' })).contact;

  assert.equal((await A.post(`${P}/integrations/billing`, { contact_id: c.id, name: '', price: 1490 })).error, 'bad_plan');
  // timing "before" so the current month is due now
  const made = await A.post(`${P}/integrations/billing`, { contact_id: c.id, name: 'ค่าบริการระบบจัดการหอพักรายเดือน', price: 1490, timing: 'before' });
  assert.ok(made.key.startsWith('cab_'));
  assert.equal(made.link.key_suffix, made.key.slice(-4));
  const H = { authorization: `Bearer ${made.key}` };

  const first = (await A.post(`${P}/integrations/billing/${made.link.id}/issue`)).result;
  assert.ok(first.issued);
  assert.equal(first.total, 1490);
  assert.equal((await A.post(`${P}/integrations/billing/${made.link.id}/issue`)).result.skipped, 'nothing_due');

  // An invoice made by hand for the same customer shows too; another customer's does not.
  await A.post(`${P}/docs`, { type: 'IV', contact_id: c.id, lines: [{ name: 'ติดตั้งระบบ', qty: 1, price: 25000 }], price_mode: 'incl' });
  await A.post(`${P}/docs`, { type: 'IV', contact_id: other.id, lines: [{ name: 'อื่น', qty: 1, price: 100 }] });

  const me = await A.get('/acc/feed/v1/me', H);
  assert.equal(me.name, 'ทิพย์สิริ ลอจ์ด');
  assert.equal(me.seller, 'เค แอนด์ บี เทค');
  const list = await A.get('/acc/feed/v1/invoices', H);
  assert.equal(list.invoices.length, 2);
  const monthly = list.invoices.find((i) => i.number === first.issued);
  assert.equal(monthly.total, '1490.00');
  assert.equal(monthly.status, 'issued');
  assert.ok(monthly.period);
  assert.ok(list.invoices.every((i) => i.centel.url.includes('doc.html?t=')), 'every bill has a public link');
  const pub = await A.get(`/acc/public/${list.invoices[1].centel.url.split('t=')[1]}`);
  assert.equal(pub.doc.contact.name, 'ทิพย์สิริ ลอจ์ด');

  // Paid: a receipt from the invoice.
  await A.post(`${P}/docs`, { type: 'RE', ref_id: monthly.id, pay: { account: '11200', method: 'transfer' } });
  const one = await A.get(`/acc/feed/v1/invoices/${monthly.id}`, H);
  assert.equal(one.status, 'paid');
  assert.ok(one.centel.receipt.startsWith('RE'));
  assert.ok(one.centel.receipt_url.includes('doc.html?t='));
  assert.equal(one.lines.length, 1);

  // Keys: a wrong one, another customer's invoice, a new key replaces the old.
  assert.equal((await A.get('/acc/feed/v1/invoices', { authorization: 'Bearer cab_' + 'x'.repeat(32) })).status, 401);
  const others = (await A.get(`${P}/docs?type=IV&contact=${other.id}`)).docs;
  assert.equal((await A.get(`/acc/feed/v1/invoices/${others[0].id}`, H)).status, 404);
  const fresh = (await A.post(`${P}/integrations/billing/${made.link.id}/key`)).key;
  assert.equal((await A.get('/acc/feed/v1/me', H)).status, 401);
  assert.equal((await A.get('/acc/feed/v1/me', { authorization: `Bearer ${fresh}` })).name, 'ทิพย์สิริ ลอจ์ด');

  const page = await A.get(`${P}/integrations/billing`);
  assert.equal(page.links.length, 1);
  assert.equal(page.links[0].last_period, first.period);
  assert.ok(page.links[0].last_used_at);
  assert.equal(page.history.length, 1);
  assert.equal(JSON.stringify(page).includes(fresh), false, 'the key is never shown again');

  await A.del(`${P}/integrations/billing/${made.link.id}`);
  assert.equal((await A.get('/acc/feed/v1/me', { authorization: `Bearer ${fresh}` })).status, 401);
});
