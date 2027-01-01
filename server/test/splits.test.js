// Split บิล: projects, member IDs, dividing costs into ติดเงิน rows, and a member's own page.
// Needs a running API (API_URL) on a disposable database.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { splitShares, memberIdFor, codeFrom, cleanCode, memberView, memberCsv } from '../src/splits.js';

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
  const res = await fetch(`${API}/api/split-public/${path}`);
  if ((res.headers.get('content-type') || '').includes('csv')) return { status: res.status, csv: await res.text() };
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
};

test('IDs and dividing', () => {
  assert.equal(cleanCode('cn-69 ทริป'), 'CN69');
  assert.equal(codeFrom('ทริปจีน'), 'TRIP');
  assert.equal(codeFrom('Japan 2027'), 'JAPAN2');
  const taken = new Set(['CN69-NAN']);
  assert.equal(memberIdFor('CN69', "P'Nan", new Set()), 'CN69-PNAN');
  assert.equal(memberIdFor('CN69', 'Nan', taken), 'CN69-NAN2');
  assert.equal(memberIdFor('CN69', 'น่าน', new Set()), 'CN69-M1');
  assert.equal(memberIdFor('CN69', 'x', new Set(), 'cn69-max'), 'CN69-MAX');

  const ms = [{ id: 'me', is_me: true }, { id: 'a' }, { id: 'b' }];
  // 100 ÷ 3: the extra satang is mine.
  assert.deepEqual(splitShares('equal', { members: ['me', 'a', 'b'] }, 100, 0, ms),
    [{ member: 'me', amount: 33.34 }, { member: 'a', amount: 33.33 }, { member: 'b', amount: 33.33 }]);
  // ¥374 at 5.218 = ฿1,951.44, three ways: each part in yuan and in baht, baht adds up exactly.
  const s = splitShares('equal', { members: ['me', 'a', 'b'] }, 1951.44, 374, ms);
  assert.deepEqual(s.map((x) => x.fx), [124.68, 124.66, 124.66]);
  assert.equal(Math.round(s.reduce((t, x) => t + x.amount, 0) * 100), 195144);
  // Without me: leftover on the first.
  assert.deepEqual(splitShares('equal', { members: ['a', 'b'] }, 0.05, 0, ms).map((x) => x.amount), [0.03, 0.02]);
  assert.deepEqual(splitShares('ratio', { weights: { a: 2, b: 1 } }, 300, 0, ms), [{ member: 'a', amount: 200 }, { member: 'b', amount: 100 }]);
  assert.deepEqual(splitShares('exact', { amounts: { me: 40, a: 60 } }, 100, 0, ms).map((x) => x.amount), [40, 60]);
  assert.throws(() => splitShares('exact', { amounts: { me: 40, a: 50 } }, 100, 0, ms), /exact_mismatch/);
  assert.throws(() => splitShares('equal', { members: ['zz'] }, 100, 0, ms), /no_members/);
  assert.deepEqual(splitShares('one', { member: 'b' }, 80, 0, ms), [{ member: 'b', amount: 80 }]);
});

test('member page shows only their own parts', () => {
  const v = memberView({
    project: { name: 'ทริปจีน', code: 'CN69', status: 'open' }, member: { id: 'a', member_id: 'CN69-NAN', person: 'Nan' }, owner: 'บุ๊ค',
    items: [
      { id: 'i1', date: '2026-12-28', note: 'DiDi', amount: 300, method: 'equal', fx: { cur: 'CNY', amt: 60, rate: 5 }, shares: [{ member: 'me', amount: 100, fx: 20 }, { member: 'a', amount: 100, fx: 20 }, { member: 'b', amount: 100, fx: 20 }] },
      { id: 'i2', date: '2026-12-27', note: 'only-b', amount: 50, method: 'one', shares: [{ member: 'b', amount: 50 }] },
    ],
    rows: [{ id: 'o1', amount: 100, repaid: [{ amount: 40, date: '2026-12-30' }], split_item_id: 'i1' }],
    today: '2027-01-01',
  });
  assert.equal(v.items.length, 1);
  assert.deepEqual(v.items[0], { id: 'i1', date: '2026-12-28', note: 'DiDi', total: 300, people: 3, method: 'equal', share: 100, left: 60, paid: 40, fx: { cur: 'CNY', total: 60, share: 20, left: 12, rate: 5, fee: undefined } });
  assert.equal(v.left, 60);
  assert.ok(!JSON.stringify(v).includes('only-b'));
  assert.ok(memberCsv(v).includes('ทริปจีน,CN69-NAN,2026-12-28,DiDi,300.00,3,100.00,CNY,20.00,40.00,60.00,บุ๊ค'));
});

test('projects, costs, ติดเงิน rows and the member page', async () => {
  const A = agent(), B = agent();
  await A.post('/auth/register', { email: `sa${run}@t.dev`, password: 'password-a', name: 'Book Owner', nickname: 'Book' });
  await B.post('/auth/register', { email: `sb${run}@t.dev`, password: 'password-b', name: 'Other' });
  const pid = crypto.randomUUID();
  let r = await A.put(`/splits/${pid}`, { name: 'ทริปจีน ธ.ค. 69', code: 'cn69', icon: '🇨🇳', start: '2026-12-19', end: '2026-12-31', members: [{ person: "P'Nan" }, { person: 'Max' }, { person: 'max' }] });
  assert.equal(r.status, 200);
  let p = r.project;
  assert.equal(p.code, 'CN69');
  assert.deepEqual(p.members.map((m) => m.memberId), ['CN69-BOOK', 'CN69-PNAN', 'CN69-MAX']);
  assert.equal(p.members[0].isMe, true);
  assert.equal(p.members[0].path, undefined);
  const me = p.members[0], nan = p.members[1], max = p.members[2];
  assert.match(nan.path, /^\/split\/CN69-PNAN-[a-zA-Z0-9]{13}$/);
  const tok = nan.path.split('-').pop();

  // Someone else can't see or change it.
  assert.equal((await B.get('/splits')).projects.length, 0);
  assert.equal((await B.put(`/splits/${pid}/items/${crypto.randomUUID()}`, { date: '2026-12-28', amount: 10, method: 'one', member: nan.id })).status, 404);

  // ¥374 DiDi three ways, on a card.
  const i1 = crypto.randomUUID();
  r = await A.put(`/splits/${pid}/items/${i1}`, {
    date: '2026-12-28', note: 'DiDi จากสนามบิน', amount: 1951.44, fx: { cur: 'CNY', amt: 374, rate: 5.0893, fee: 2.5, date: '2026-12-28', src: 'bot' },
    card: { name: 'America Express', cutDay: 17, dueDay: 5 }, method: 'equal', members: [me.id, nan.id, max.id],
  });
  assert.equal(r.status, 200);
  assert.equal(r.ious.length, 2);
  const nanRow = r.ious.find((o) => o.person === "P'Nan");
  assert.equal(nanRow.amount, 650.44);
  assert.equal(nanRow.fx.amt, 124.66);
  assert.equal(nanRow.card.cutDay, 17);
  assert.equal(nanRow.splitItemId, i1);
  assert.equal(nanRow.dir, 'owed');
  // KFC only Nan and me.
  const i2 = crypto.randomUUID();
  r = await A.put(`/splits/${pid}/items/${i2}`, { date: '2026-12-28', note: 'KFC', amount: 200, method: 'equal', members: [me.id, nan.id] });
  assert.deepEqual(r.ious.map((o) => [o.person, o.amount]), [["P'Nan", 100]]);
  // The rows are ordinary ติดเงิน rows: in bootstrap, with the link back.
  const boot = await A.get('/bootstrap');
  if (boot.ious) assert.equal(boot.ious.filter((o) => o.splitItemId).length, 3);

  // Nan's page: their own parts, not Max's, no sign-in.
  let v = await pub(tok);
  assert.equal(v.status, 200);
  assert.equal(v.member.id, 'CN69-PNAN');
  assert.equal(v.project.name, 'ทริปจีน ธ.ค. 69');
  assert.equal(v.owner.name, 'Book');
  assert.equal(v.items.length, 2);
  assert.equal(v.left, 750.44);
  assert.equal(v.items[0].people, 3);
  assert.ok(!JSON.stringify(v).includes('Max'));
  assert.equal((await pub('x'.repeat(13))).status, 404);
  const csv = await pub(`${tok}.csv`);
  assert.ok(csv.csv.includes('CN69-PNAN'));

  // Nan pays back the KFC part (ติ๊กจ่าย as usual): it can't then be taken off them or deleted.
  await A.post('/iou-pay', { ids: [r.ious[0].id], date: '2026-12-31' });
  v = await pub(tok);
  assert.equal(v.left, 650.44);
  assert.equal(v.items.find((x) => x.note === 'KFC').paidOn, '2026-12-31');
  assert.equal((await A.put(`/splits/${pid}/items/${i2}`, { date: '2026-12-28', note: 'KFC', amount: 200, method: 'one', member: me.id })).error, 'has_repaid');
  assert.equal((await A.del(`/splits/${pid}/items/${i2}`)).error, 'has_repaid');
  // Changing the DiDi split to Nan only: Max's row goes, Nan's grows.
  r = await A.put(`/splits/${pid}/items/${i1}`, { date: '2026-12-28', note: 'DiDi จากสนามบิน', amount: 1951.44, fx: { cur: 'CNY', amt: 374, rate: 5.0893 }, method: 'ratio', weights: { [nan.id]: 1, [me.id]: 1 } });
  assert.equal(r.removed.length, 1);
  assert.equal(r.ious[0].amount, 975.72);
  // A member with parts can't be removed.
  assert.equal((await A.put(`/splits/${pid}`, { name: 'ทริปจีน ธ.ค. 69', code: 'CN69', members: [{ id: max.id, person: 'Max' }] })).error, 'member_in_use');
  // Max has no parts now: removable. Renaming Nan renames their rows; their link keeps working.
  r = await A.put(`/splits/${pid}`, { name: 'ทริปจีน ธ.ค. 69', code: 'CN69', members: [{ id: nan.id, person: 'Nan' }] });
  assert.deepEqual(r.project.members.map((m) => m.memberId), ['CN69-BOOK', 'CN69-PNAN']);
  assert.equal((await A.get('/bootstrap')).ious.filter((o) => o.splitItemId).every((o) => o.person === 'Nan'), true);
  assert.equal((await pub(tok)).member.person, 'Nan');
  // New link: the old one stops.
  const nl = (await A.post(`/splits/${pid}/members/${nan.id}/renew`)).member;
  assert.equal((await pub(tok)).status, 404);
  assert.equal((await pub(nl.path.split('-').pop())).status, 200);

  // Moving an old ติดเงิน row in: a cost that person pays in full; a new person joins.
  const old = crypto.randomUUID();
  await A.put(`/ious/${old}`, { dir: 'owed', kind: 'advance', person: 'Kim', amount: 135.79, date: '2026-12-30', note: 'ค่าแท็กซี่', fx: { cur: 'CNY', amt: 26, rate: 5.08 } });
  r = await A.post(`/splits/${pid}/adopt`, { ids: [old] });
  assert.equal(r.ious[0].id, old);
  assert.equal(r.project.members.at(-1).memberId, 'CN69-KIM');
  const adopted = r.project.items.find((i) => i.id === r.ious[0].splitItemId);
  assert.equal(adopted.method, 'one');
  assert.equal(adopted.shares[0].fx, 26);
  assert.equal((await A.post(`/splits/${pid}/adopt`, { ids: [old] })).ious.length, 0);

  // Kim's main ติดเงิน link leaves out what is in a project; a row outside it still shows.
  const loose = crypto.randomUUID();
  await A.put(`/ious/${loose}`, { dir: 'owed', kind: 'advance', person: 'Kim', amount: 50, date: '2026-12-31', note: 'กาแฟ' });
  const kimTok = (await A.post('/iou-shares', { person: 'Kim' })).share.token;
  const mainLink = async () => (await fetch(`${API}/api/iou-public/${kimTok}?preview=1`)).json();
  let main = await mainLink();
  assert.deepEqual(main.items.map((o) => o.id), [loose]);
  assert.equal((await fetch(`${API}/api/iou-public/${kimTok}/files/${crypto.randomUUID()}`)).status, 404);
  // A round closed from the main link only takes rows outside projects.
  const round = await A.post('/iou-rounds', { person: 'Kim' });
  assert.equal(round.status, 200);
  assert.deepEqual(round.round.items.map((o) => o.id), [loose]);

  // Deleting the project leaves the ติดเงิน rows as ordinary ones.
  await A.del(`/splits/${pid}`);
  const after = (await A.get('/bootstrap')).ious;
  assert.ok(after.some((o) => o.id === old && !o.splitItemId));
  main = await mainLink();
  assert.ok(main.items.some((o) => o.id === old));
  assert.equal((await pub(nl.path.split('-').pop())).status, 404);
});
