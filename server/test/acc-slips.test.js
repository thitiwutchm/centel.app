// Transfer slips on receipts and paid expenses (pay.slips). Needs a running API (API_URL) on a
// disposable database, with a receipts bucket (any S3-compatible store).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const API = process.env.API_URL || 'http://localhost:3999';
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

const A = agent();
const B = agent();
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64').toString('base64');
let P, re, customer;

test('upload a slip and keep it on a new receipt', async () => {
  await A.post('/auth/register', { email: `slip${run}@t.dev`, password: 'password-a', name: 'A' });
  await B.post('/auth/register', { email: `slipb${run}@t.dev`, password: 'password-b', name: 'B' });
  P = `/acc/b/${(await A.post('/acc/businesses', { name: 'ร้านสลิป', vat_registered: false })).id}`;
  customer = (await A.post(`${P}/contacts`, { name: 'ลูกค้า ก', kind: 'customer' })).contact;

  assert.equal((await A.post(`${P}/slips`, { mediaType: 'text/plain', data: 'eA==' })).error, 'bad_file');
  const up = await A.post(`${P}/slips`, { mediaType: 'image/png', data: png, name: 'slip.png' });
  assert.match(up.key, /^acc\/[0-9a-f-]+\/slip-[0-9a-f-]+\.png$/);
  assert.ok(up.url);
  assert.equal(up.name, 'slip.png');

  re = (await A.post(`${P}/docs`, {
    type: 'RE', date: '2026-11-05', contact_id: customer.id, lines: [{ name: 'ค่าบริการ', qty: 1, price: 1000 }],
    pay: { account: '11200', method: 'transfer', slips: [{ key: up.key, name: 'slip.png', url: 'x' }, { key: 'acc/someone-else/x.png' }] },
  })).doc;
  assert.deepEqual(re.pay.slips, [{ key: up.key, name: 'slip.png' }]);
  const got = (await A.get(`${P}/docs/${re.id}`)).doc;
  assert.equal(got.pay.slips.length, 1);
  assert.ok(got.pay.slips[0].url);
  const list = (await A.get(`${P}/docs?type=RE`)).docs;
  assert.equal(list.find((d) => d.id === re.id).slip_count, 1);
  // The customer's public link never shows slips.
  const { token } = await A.post(`${P}/docs/${re.id}/share`);
  const pub = await A.get(`/acc/public/${token}`);
  assert.equal(pub.doc.number, re.number);
  assert.equal(pub.doc.pay.slips, undefined);
});

test('add / remove slips on a saved receipt; editing keeps them', async () => {
  const up = await A.post(`${P}/slips`, { mediaType: 'application/pdf', data: Buffer.from('%PDF-1.4').toString('base64') });
  const cur = (await A.get(`${P}/docs/${re.id}`)).doc.pay.slips;
  let r = await A.post(`${P}/docs/${re.id}/slips`, { slips: [...cur, { key: up.key }] });
  assert.equal(r.pay.slips.length, 2);
  assert.equal(r.pay.account, '11200');
  // An edit that sends pay without slips keeps them.
  const ed = (await A.put(`${P}/docs/${re.id}`, { type: 'RE', date: '2026-11-06', contact_id: customer.id, lines: [{ name: 'ค่าบริการ', qty: 1, price: 1000 }], pay: { account: '11200' } })).doc;
  assert.equal(ed.pay.slips.length, 2);
  r = await A.post(`${P}/docs/${re.id}/slips`, { slips: [] });
  assert.equal(r.pay.slips.length, 0);
  // Another person cannot touch it.
  assert.equal((await B.post(`${P}/docs/${re.id}/slips`, { slips: [] })).status, 404);
  assert.equal((await B.post(`${P}/slips`, { mediaType: 'image/png', data: png })).status, 404);
});

test('an unpaid expense has nowhere to put slips', async () => {
  const vendor = (await A.post(`${P}/contacts`, { name: 'ผู้ขาย', kind: 'vendor' })).contact;
  const ex = (await A.post(`${P}/docs`, { type: 'EX', date: '2026-11-05', contact_id: vendor.id, lines: [{ name: 'ของ', qty: 1, price: 100, account: '53000' }] })).doc;
  assert.equal((await A.post(`${P}/docs/${ex.id}/slips`, { slips: [] })).error, 'not_paid');
});
