// ติดเงิน collection rounds (migrations/056_iou_rounds.sql). On a person's link I close a round
// (ปิดรอบเรียกเก็บ): what they still owe me that is not in a round yet becomes one statement with
// a running number (รอบ 1, 2, 3 …), a reference like NAN-03, a pay-by date and a note. The person
// opens each round at /iou/<slug>-<token>/r/<no>, a page that does not change, and can download
// it as a spreadsheet for their own bookkeeping.
//
// The round keeps a copy of each item as billed (amount left when the round was closed), so the
// statement's figures stay put; whether each item has been paid since is read live from ious.
import express from 'express';
import { pool, asUser } from './db.js';
import { requireUser, rateLimit } from './auth.js';
import { cleanSlug, cleanNote, personKey, cardDates } from './iouShare.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status, expose: true });
const isUuid = (s) => typeof s === 'string' && /^[0-9a-f-]{36}$/i.test(s);
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const r2 = (n) => Math.round(n * 100) / 100;
const ymd = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : d || undefined);

const left = (o) => Math.max(0, r2(Number(o.amount) - (o.repaid || []).reduce((s, x) => s + (Number(x.amount) || 0), 0)));
const lastPaid = (o) => (o.repaid || []).reduce((m, x) => (x.date > m ? x.date : m), '');

// "NAN-03": the link's word (or the person's name) in capitals, then the round number.
export function roundRef(word, no) {
  const base = cleanSlug(word).replace(/_/g, '').toUpperCase().slice(0, 8) || 'IOU';
  return `${base}-${String(no).padStart(2, '0')}`;
}

// What the round keeps of an item when it is closed.
export function snapItem(o) {
  const l = left(o);
  const s = { id: o.id, date: ymd(o.date), note: o.note || (o.kind === 'advance' ? 'สำรองจ่าย' : 'ยืมเงิน'), kind: o.kind, amount: r2(Number(o.amount)), left: l };
  if (o.fx && o.fx.cur && Number(o.fx.amt) > 0 && Number(o.amount) > 0) {
    s.fx = { cur: o.fx.cur, amt: r2((Number(o.fx.amt) * l) / Number(o.amount)) };
    if (Number(o.fx.rate) > 0) s.fx.rate = Number(o.fx.rate);
    if (Number(o.fx.fee) > 0) s.fx.fee = Number(o.fx.fee);
    if (o.fx.date) s.fx.date = o.fx.date;
  }
  if (o.card && o.card.name) {
    s.card = { name: o.card.name };
    const cd = cardDates(s.date, o.card);
    if (cd) Object.assign(s, cd);
  }
  return s;
}

// A round as the person (and I) see it now: each billed item with what is still left of it.
// An item paid off, or deleted from the app since, counts as nothing left.
export function roundView(r, rows, today) {
  const byId = new Map(rows.filter((o) => o.round_id === r.id).map((o) => [o.id, o]));
  const items = (r.items || []).map((s) => {
    const o = byId.get(s.id);
    const billed = Number(s.left);
    const l = o ? Math.min(billed, left(o)) : 0;
    const x = { id: s.id, date: s.date, note: s.note, kind: s.kind, amount: billed, left: l, paid: r2(billed - l) };
    if (s.fx) x.fx = { ...s.fx, left: billed > 0 ? r2((s.fx.amt * l) / billed) : 0 };
    if (s.card) x.card = { ...s.card };
    if (s.cut) x.cut = s.cut;
    if (s.cardDue) x.cardDue = s.cardDue;
    if (!o) x.removed = true;
    else if (!(l > 0)) x.paidOn = lastPaid(o) || undefined;
    return x;
  });
  const total = r2(items.reduce((t, x) => t + x.amount, 0));
  const leftSum = r2(items.reduce((t, x) => t + x.left, 0));
  const due = ymd(r.due);
  const status = r.status === 'void' ? 'void' : !(leftSum > 0) ? 'paid' : leftSum < total ? 'partial' : 'open';
  const paidOn = status === 'paid' ? items.reduce((m, x) => (x.paidOn && x.paidOn > m ? x.paidOn : m), '') || undefined : undefined;
  return {
    id: r.id, no: r.no, ref: r.ref, person: r.person, due, note: r.note || undefined,
    createdAt: r.created_at, closedOn: ymd(new Date(new Date(r.created_at).getTime() + 7 * 3600e3)),
    from: items.reduce((m, x) => (!m || x.date < m ? x.date : m), '') || undefined,
    to: items.reduce((m, x) => (x.date > m ? x.date : m), '') || undefined,
    count: items.length, total, left: leftSum, paid: r2(total - leftSum), status, paidOn,
    overdue: status !== 'paid' && status !== 'void' && !!due && !!today && due < today,
    items,
  };
}
// The same without the items, for lists.
export const roundBrief = (v) => { const { items, ...rest } = v; return rest; };

// Every round of one person, newest first, with their live state.
export async function roundsFor(db, ownerId, key, today) {
  const rounds = (await db.query('select * from iou_rounds where owner_id = $1 and person_key = $2 order by no desc', [ownerId, key])).rows;
  if (!rounds.length) return [];
  const rows = (await db.query('select id, amount, repaid, round_id from ious where owner_id = $1 and round_id = any($2::uuid[])',
    [ownerId, rounds.map((r) => r.id)])).rows;
  return rounds.map((r) => roundView(r, rows, today));
}

// Spreadsheet of one round for their own books (UTF-8 with BOM so Excel reads Thai).
export function roundCsv(v, ownerName) {
  const q = (s) => { const t = String(s == null ? '' : s); return /[",\n\r]/.test(t) || /^[=+\-@]/.test(t) ? `"${(/^[=+\-@]/.test(t) ? "'" : '') + t.replace(/"/g, '""')}"` : t; };
  const lines = [['เลขอ้างอิง', 'รอบ', 'วันที่', 'รายการ', 'ประเภท', 'บัตร', 'ยอด (บาท)', 'สกุลเงินเดิม', 'ยอดสกุลเดิม', 'จ่ายแล้ว (บาท)', 'คงค้าง (บาท)', 'สถานะ', 'จ่ายเมื่อ', 'ครบกำหนด', 'เจ้าหนี้']];
  for (const x of v.items) {
    lines.push([v.ref, v.no, x.date, x.note, x.kind === 'loan' ? 'ยืมเงิน' : 'สำรองจ่าย', x.card ? x.card.name : '', x.amount.toFixed(2),
      x.fx ? x.fx.cur : '', x.fx ? x.fx.amt.toFixed(2) : '', x.paid.toFixed(2), x.left.toFixed(2),
      x.removed ? 'ยกเลิก' : x.left > 0 ? (x.paid > 0 ? 'จ่ายบางส่วน' : 'ค้างจ่าย') : 'จ่ายแล้ว', x.paidOn || '', v.due || '', ownerName]);
  }
  lines.push(['', '', '', 'รวม', '', '', v.total.toFixed(2), '', '', v.paid.toFixed(2), v.left.toFixed(2), '', '', '', '']);
  return '\ufeff' + lines.map((l) => l.map(q).join(',')).join('\r\n') + '\r\n';
}

const bangkokToday = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);

/* ---------- Owner: /api/iou-rounds ---------- */

export const iouRoundRouter = express.Router();
iouRoundRouter.use(requireUser);

iouRoundRouter.get('/', wrap(async (req, res) => {
  const key = personKey(req.query.person);
  if (!key) throw bad('bad_person');
  const out = await asUser(req.user.id, (db) => roundsFor(db, req.user.id, key, bangkokToday()));
  res.json({ rounds: out });
}));

// POST { person, ids?, due?, note? }: close a round of what they still owe me and is not in a
// round yet (only these ids, if given).
iouRoundRouter.post('/', rateLimit(60, 60 * 60000), wrap(async (req, res) => {
  const b = req.body || {};
  const person = String(b.person || '').trim().slice(0, 80);
  const key = personKey(person);
  if (!key) throw bad('bad_person');
  const ids = Array.isArray(b.ids) ? [...new Set(b.ids.filter(isUuid))].slice(0, 300) : null;
  if (ids && !ids.length) throw bad('no_items');
  const due = b.due ? (isDate(b.due) ? b.due : null) : null;
  if (b.due && !due) throw bad('bad_due');
  const note = cleanNote(b.note);
  const out = await asUser(req.user.id, async (db) => {
    // One round at a time per person, so two taps can't take the same number.
    await db.query('select pg_advisory_xact_lock(hashtext($1))', [`iou-round:${req.user.id}:${key}`]);
    let rows = (await db.query(
      "select * from ious where dir = 'owed' and lower(btrim(person)) = $1 and round_id is null and split_item_id is null order by date, created_at for update",
      [key])).rows.filter((o) => left(o) > 0);
    if (ids) rows = rows.filter((o) => ids.includes(o.id));
    if (!rows.length) throw bad('no_items');
    const no = Number((await db.query('select coalesce(max(no), 0) + 1 as n from iou_rounds where person_key = $1', [key])).rows[0].n);
    const share = (await db.query('select slug from iou_shares where person_key = $1', [key])).rows[0];
    const items = rows.map(snapItem);
    const r = (await db.query(
      `insert into iou_rounds (person_key, person, no, ref, due, note, items, total)
       values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8) returning *`,
      [key, person, no, roundRef((share && share.slug) || person, no), due, note, JSON.stringify(items), r2(items.reduce((t, x) => t + x.left, 0))])).rows[0];
    await db.query('update ious set round_id = $1 where id = any($2::uuid[])', [r.id, rows.map((o) => o.id)]);
    return roundView(r, rows.map((o) => ({ ...o, round_id: r.id })), bangkokToday());
  });
  res.json({ ok: true, round: out });
}));

// PUT /:id { due?, note? }: change the pay-by date or the note.
iouRoundRouter.put('/:id', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('bad_id');
  const b = req.body || {};
  const due = b.due === undefined ? undefined : b.due ? (isDate(b.due) ? b.due : null) : '';
  if (due === null) throw bad('bad_due');
  const out = await asUser(req.user.id, async (db) => {
    const r = (await db.query(
      `update iou_rounds set due = case when $2::boolean then $3::date else due end,
         note = case when $4::boolean then $5 else note end, updated_at = now() where id = $1 returning *`,
      [req.params.id, due !== undefined, due || null, b.note !== undefined, cleanNote(b.note)])).rows[0];
    if (!r) throw bad('not_found', 404);
    const rows = (await db.query('select id, amount, repaid, round_id from ious where round_id = $1', [r.id])).rows;
    return roundView(r, rows, bangkokToday());
  });
  res.json({ ok: true, round: out });
}));

// POST /:id/void: the round is cancelled (its page says so) and its items wait for the next one.
iouRoundRouter.post('/:id/void', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('bad_id');
  const out = await asUser(req.user.id, async (db) => {
    const r = (await db.query("update iou_rounds set status = 'void', updated_at = now() where id = $1 returning *", [req.params.id])).rows[0];
    if (!r) throw bad('not_found', 404);
    await db.query('update ious set round_id = null where round_id = $1', [r.id]);
    return roundView(r, [], bangkokToday());
  });
  res.json({ ok: true, round: out });
}));

/* ---------- Public: /api/iou-public/:token/rounds/:no[.csv] ---------- */

export const publicRoundRouter = express.Router();
const loadShare = async (token) => {
  if (!/^[a-zA-Z0-9]{13}$/.test(token)) return null;
  return (await pool.query('select * from iou_shares where token = $1', [token])).rows[0] || null;
};
publicRoundRouter.get('/:token/rounds/:no', rateLimit(120, 60 * 60000), wrap(async (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
  const m = /^(\d{1,4})(\.csv)?$/.exec(String(req.params.no || ''));
  const share = await loadShare(String(req.params.token || ''));
  if (!m || !share) throw bad('not_found', 404);
  const r = (await pool.query('select * from iou_rounds where owner_id = $1 and person_key = $2 and no = $3', [share.owner_id, share.person_key, Number(m[1])])).rows[0];
  if (!r) throw bad('not_found', 404);
  const owner = (await pool.query('select display_name, nickname from users where id = $1', [share.owner_id])).rows[0];
  if (!owner) throw bad('not_found', 404);
  const ownerName = owner.nickname || owner.display_name;
  const rows = (await pool.query('select id, amount, repaid, round_id from ious where owner_id = $1 and round_id = $2', [share.owner_id, r.id])).rows;
  const today = bangkokToday();
  const v = roundView(r, rows, today);
  if (m[2]) {
    const name = `${v.ref}.csv`;
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name.replace(/[^\w.-]/g, '_')}"` });
    return res.send(roundCsv(v, ownerName));
  }
  // Receipts and slips I attached to these items.
  const ids = v.items.filter((x) => !x.removed).map((x) => x.id);
  if (ids.length) {
    const files = (await pool.query(
      'select id, iou_ids, kind, name, type, size from iou_files where owner_id = $1 and iou_ids && $2::uuid[] order by created_at',
      [share.owner_id, ids])).rows;
    for (const x of v.items) {
      const fs = files.filter((f) => f.iou_ids.includes(x.id));
      if (fs.length) x.files = fs.map((f) => ({ id: f.id, kind: f.kind, name: f.name, type: f.type, size: f.size, shared: f.iou_ids.length > 1 }));
    }
  }
  delete v.id;
  res.json({ owner: { name: ownerName }, person: share.person, round: v, promptpay: share.promptpay || null, today });
}));
