// ติดเงิน share links (migrations/052_iou_share.sql): one link per person who owes me money,
// centel.app/iou/<slug>-<token>, that they can open without signing in. The page lists only
// what that person still owes me (dir 'owed'), and for anything I put on a credit card, when
// the card's statement is cut and when to pay it back by. It never shows wallets, other
// people, what I owe them, or anything else of mine; just my nickname.
//
// Only the token opens the page (13 characters, about 76 bits); the slug in front of it is a
// friendly word for the person and is never looked up. A new token stops the old link at once.
import crypto from 'node:crypto';
import express from 'express';
import { pool, asUser } from './db.js';
import { requireUser, rateLimit } from './auth.js';
import { sendFile } from './iouFiles.js';
import { roundsFor, roundBrief } from './iouRounds.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status, expose: true });
const isUuid = (s) => typeof s === 'string' && /^[0-9a-f-]{36}$/i.test(s);

// No '-' (it separates slug and token) and no look-alike characters (0/O, 1/l/I).
const ALPHA = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function newToken(n = 13) {
  const b = crypto.randomBytes(n * 2);
  let out = '';
  for (let i = 0; out.length < n && i < b.length; i++) if (b[i] < 228) out += ALPHA[b[i] % 57];
  return out.length === n ? out : newToken(n);
}
export const personKey = (s) => String(s || '').trim().toLowerCase();
// a-z, 0-9 and '_' only, up to 24: "P'Nan" → "pnan". Empty for a Thai-only name.
export const cleanSlug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9_]+/g, '').slice(0, 24);
// 10-digit phone, 13-digit citizen / tax id or 15-digit e-wallet id; anything else is dropped.
export const cleanPromptPay = (s) => { const d = String(s || '').replace(/\D/g, ''); return [10, 13, 15].includes(d.length) ? d : null; };
// Message to the person: up to 500 characters, blank lines squeezed, empty → none.
export const cleanNote = (s) => String(s || '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 500) || null;
export const sharePath = (r) => `/iou/${r.slug ? `${r.slug}-` : ''}${r.token}`;

/* ---------- Card dates ----------
   Spent on day D with a card whose statement is cut on day C: it is on this month's
   statement when D ≤ C, else next month's. The card bill is due on the first due day after
   that cut. Short months clamp (cut day 31 → 30 Nov, 28/29 Feb). */
const dim = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const ymd = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(Math.min(d, dim(y, m))).padStart(2, '0')}`;
const next = (y, m) => (m === 12 ? [y + 1, 1] : [y, m + 1]);
export function cardDates(date, card) {
  if (!card || !card.cutDay || !/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return null;
  let [y, m, d] = date.split('-').map(Number);
  const c = card.cutDay;
  if (d > Math.min(c, dim(y, m))) [y, m] = next(y, m);
  const out = { cut: ymd(y, m, c) };
  if (card.dueDay) {
    const [dy, dm] = card.dueDay > c ? [y, m] : next(y, m);
    out.cardDue = ymd(dy, dm, card.dueDay);
  }
  return out;
}

const left = (o) => {
  const paid = (o.repaid || []).reduce((s, x) => s + (Number(x.amount) || 0), 0);
  return Math.max(0, Math.round((Number(o.amount) - paid) * 100) / 100);
};
const lastPaid = (o) => (o.repaid || []).reduce((m, x) => (x.date > m ? x.date : m), '');

// What the person sees: their open items, soonest pay-by first, and what they paid off this past year.
export function publicView(owner, share, rows, today = new Date().toISOString().slice(0, 10)) {
  const items = [];
  const done = [];
  for (const o of rows) {
    const l = left(o);
    const cd = cardDates(o.date, o.card);
    const item = {
      id: o.id,
      note: o.note || (o.kind === 'advance' ? 'สำรองจ่าย' : 'ยืมเงิน'), kind: o.kind, date: o.date,
      amount: Number(o.amount), left: l, paid: Math.round((Number(o.amount) - l) * 100) / 100,
    };
    // Entered in another currency: what the slip said, beside the baht it came to.
    // The friend can choose to pay back in that currency instead: the same share of what's left,
    // plus the day's rate and fee so the page can say how the baht figure was worked out.
    if (o.fx && o.fx.cur && Number(o.fx.amt) > 0) {
      const amt = Number(o.fx.amt);
      item.fx = { cur: o.fx.cur, amt, left: Math.round((Number(o.amount) > 0 ? (amt * l) / Number(o.amount) : 0) * 100) / 100 };
      if (Number(o.fx.rate) > 0) item.fx.rate = Number(o.fx.rate);
      if (Number(o.fx.fee) > 0) item.fx.fee = Number(o.fx.fee);
      if (o.fx.date) item.fx.date = o.fx.date;
    }
    if (o.card) item.card = { name: o.card.name, cutDay: o.card.cutDay || undefined, dueDay: o.card.dueDay || undefined };
    if (cd) Object.assign(item, cd);
    if (o.due) item.due = o.due;
    item.payBy = o.due || (cd && (cd.cardDue || cd.cut)) || undefined;
    if (l > 0) items.push(item);
    else {
      const at = lastPaid(o);
      // Paid off in the last 60 days, so they can see it went through.
      // Paid off in the last year: still listed, under the month it was due, with its receipts.
      if (at && (Date.parse(today) - Date.parse(at)) / 864e5 <= 365) done.push({ ...item, paidOn: at });
    }
  }
  items.sort((a, b) => (a.payBy || '9999').localeCompare(b.payBy || '9999') || a.date.localeCompare(b.date));
  done.sort((a, b) => b.paidOn.localeCompare(a.paidOn));
  const total = Math.round(items.reduce((s, x) => s + x.left, 0) * 100) / 100;
  const payBys = items.map((x) => x.payBy).filter(Boolean).sort();
  return {
    owner: { name: owner.nickname || owner.display_name },
    person: share.person,
    total,
    nextPayBy: payBys[0] || null,
    overdue: items.filter((x) => x.payBy && x.payBy < today).length,
    items,
    done: done.slice(0, 100),
    paidTotal: Math.round(done.slice(0, 100).reduce((t, x) => t + x.amount, 0) * 100) / 100,
    promptpay: share.promptpay || null,
    note: share.note ? { text: share.note, at: share.note_at || null } : null,
    today,
  };
}

// The card's own picture, as I set it in the app: the credit card bill it was picked from
// (planner bills, by id, else by name), else a credit-card wallet with the same name.
// An emoji or a small data:image URL; anything else is dropped.
const CARD_IMG = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/;
const iconOk = (s) => typeof s === 'string' && (CARD_IMG.test(s) ? s.length < 200000 : s.length > 0 && s.length <= 16 && !/[<>"'&]/.test(s));
export function cardIcons(rows, bills = [], wallets = []) {
  const key = (s) => String(s || '').trim().toLowerCase();
  const byId = new Map(), byName = new Map();
  for (const w of wallets) if (iconOk(w.icon)) byName.set(key(w.name), w.icon);
  for (const b of bills) {
    if (!b || !iconOk(b.icon)) continue;
    byId.set(b.id, b.icon);
    if (b.category === 'credit') byName.set(key(b.name), b.icon);
  }
  const out = {};
  for (const o of rows) {
    if (!o.card) continue;
    const ic = (o.card.billId && byId.get(o.card.billId)) || byName.get(key(o.card.name));
    if (ic) out[key(o.card.name)] = ic;
  }
  return out;
}

const bangkokToday = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);

/* ---------- Public: GET /api/iou-public/:token ---------- */

export const publicIouRouter = express.Router();
publicIouRouter.get('/:token', rateLimit(120, 60 * 60000), wrap(async (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
  const token = String(req.params.token || '');
  if (!/^[a-zA-Z0-9]{13}$/.test(token)) throw bad('not_found', 404);
  const share = (await pool.query('select * from iou_shares where token = $1', [token])).rows[0];
  if (!share) throw bad('not_found', 404);
  const owner = (await pool.query('select display_name, nickname from users where id = $1', [share.owner_id])).rows[0];
  if (!owner) throw bad('not_found', 404);
  const rows = (await pool.query(
    "select id, kind, amount, date, due, note, repaid, card, fx, round_id from ious where owner_id = $1 and dir = 'owed' and lower(btrim(person)) = $2 and (split_item_id is null or round_id is not null) order by date, created_at",
    [share.owner_id, share.person_key])).rows;
  // The owner's own preview (from the app) does not count as a view.
  if (req.query.preview !== '1') await pool.query('update iou_shares set views = views + 1, viewed_at = now() where id = $1', [share.id]);
  const view = publicView(owner, share, rows, bangkokToday());
  // Collection rounds (migration 056): each round's state, newest first (cancelled ones left
  // out), which round each item was billed in, and what is not in a round yet.
  const rounds = (await roundsFor(pool, share.owner_id, share.person_key, view.today)).filter((r) => r.status !== 'void');
  const noOf = new Map();
  for (const r of rounds) for (const x of r.items) noOf.set(x.id, r.no);
  for (const x of [...view.items, ...view.done]) if (noOf.has(x.id)) x.round = noOf.get(x.id);
  view.rounds = rounds.map(roundBrief);
  const unbilled = view.items.filter((x) => !x.round);
  view.unbilled = { count: unbilled.length, total: Math.round(unbilled.reduce((t, x) => t + x.left, 0) * 100) / 100 };
  if (rows.some((o) => o.card)) {
    const planner = (await pool.query('select data from planner where user_id = $1', [share.owner_id])).rows[0];
    const wallets = (await pool.query("select name, icon from wallets where owner_id = $1 and icon is not null", [share.owner_id])).rows;
    const icons = cardIcons(rows, (planner && planner.data && planner.data.bills) || [], wallets);
    for (const x of view.items) if (x.card && icons[x.card.name.trim().toLowerCase()]) x.card.icon = icons[x.card.name.trim().toLowerCase()];
  }
  // Each item's receipts and slips, newest last, so they can download each one.
  const ids = rows.map((o) => o.id);
  if (ids.length) {
    const files = (await pool.query(
      'select id, iou_ids, kind, name, type, size from iou_files where owner_id = $1 and iou_ids && $2::uuid[] order by created_at',
      [share.owner_id, ids])).rows;
    for (const x of [...view.items, ...view.done]) {
      const fs = files.filter((f) => f.iou_ids.includes(x.id));
      if (fs.length) x.files = fs.map((f) => ({ id: f.id, kind: f.kind, name: f.name, type: f.type, size: f.size, shared: f.iou_ids.length > 1 }));
    }
  }
  res.json(view);
}));

// GET /api/iou-public/:token/files/:id[?dl=1]: one receipt, only if it belongs to an item
// of this person's that the page shows.
publicIouRouter.get('/:token/files/:id', rateLimit(300, 60 * 60000), wrap(async (req, res) => {
  res.set({ 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
  const token = String(req.params.token || '');
  if (!/^[a-zA-Z0-9]{13}$/.test(token) || !/^[0-9a-f-]{36}$/i.test(req.params.id)) throw bad('not_found', 404);
  const share = (await pool.query('select * from iou_shares where token = $1', [token])).rows[0];
  if (!share) throw bad('not_found', 404);
  const f = (await pool.query(
    `select f.* from iou_files f where f.id = $1 and f.owner_id = $2 and exists (
       select 1 from ious o where o.id = any(f.iou_ids) and o.owner_id = $2 and o.dir = 'owed' and lower(btrim(o.person)) = $3
         and (o.split_item_id is null or o.round_id is not null))`,
    [req.params.id, share.owner_id, share.person_key])).rows[0];
  if (!f) throw bad('not_found', 404);
  await sendFile(res, share.owner_id, f, req.query.dl === '1');
}));

/* ---------- Owner: /api/iou-shares ---------- */

const shareOut = (r) => ({
  id: r.id, person: r.person, slug: r.slug || '', token: r.token, path: sharePath(r), promptpay: r.promptpay || '', note: r.note || '', noteAt: r.note_at || undefined,
  views: r.views, viewedAt: r.viewed_at || undefined, createdAt: r.created_at,
});

export const iouShareRouter = express.Router();
iouShareRouter.use(requireUser);

iouShareRouter.get('/', wrap(async (req, res) => {
  const rows = await asUser(req.user.id, async (db) => (await db.query('select * from iou_shares order by person')).rows);
  res.json({ shares: rows.map(shareOut) });
}));

// Turn a person's link on, change its slug or PromptPay, or (renew: true) give it a new token.
iouShareRouter.post('/', rateLimit(60, 60 * 60000), wrap(async (req, res) => {
  const b = req.body || {};
  const person = String(b.person || '').trim().slice(0, 80);
  if (!person) throw bad('bad_person');
  const slug = b.slug === undefined ? cleanSlug(person) : cleanSlug(b.slug);
  const pp = b.promptpay === undefined ? undefined : cleanPromptPay(b.promptpay);
  if (b.promptpay && pp === null) throw bad('bad_promptpay');
  const note = b.note === undefined ? undefined : cleanNote(b.note);
  const row = await asUser(req.user.id, async (db) => {
    const cur = (await db.query('select * from iou_shares where person_key = $1', [personKey(person)])).rows[0];
    if (!cur) {
      return (await db.query(
        `insert into iou_shares (person_key, person, slug, token, promptpay, note, note_at)
         values ($1, $2, $3, $4, $5, $6, case when $6::text is null then null else now() end) returning *`,
        [personKey(person), person, slug || null, newToken(), pp || null, note || null])).rows[0];
    }
    return (await db.query(
      `update iou_shares set person = $2, slug = $3, promptpay = $4, token = $5, updated_at = now(),
         views = case when $6 then 0 else views end, viewed_at = case when $6 then null else viewed_at end,
         note = $7, note_at = case when $7::text is null then null when $7::text is distinct from note then now() else note_at end
       where id = $1 returning *`,
      [cur.id, person, (b.slug === undefined ? cur.slug : slug) || null, pp === undefined ? cur.promptpay : pp,
        b.renew ? newToken() : cur.token, !!b.renew, note === undefined ? cur.note : note])).rows[0];
  });
  res.json({ ok: true, share: shareOut(row) });
}));

iouShareRouter.delete('/:id', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('bad_id');
  await asUser(req.user.id, (db) => db.query('delete from iou_shares where id = $1', [req.params.id]));
  res.json({ ok: true });
}));
