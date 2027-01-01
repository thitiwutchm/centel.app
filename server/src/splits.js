// Split บิล (migrations/057_splits.sql): a named project, like a trip, with members who each have
// their own ID in it (CN69-NAN) and their own page, centel.app/split/<ID>-<token>. A cost is put
// in once and divided between the members who shared it. I am the only payer in this version,
// so each other member's part becomes a ติดเงิน row they owe me (ious.split_item_id), and their
// usual link, rounds, ติ๊กจ่าย and receipts keep working. My own part is only shown.
//
// The member's page shows only their own parts: never another member's amounts.
import express from 'express';
import { pool, asUser } from './db.js';
import { requireUser, rateLimit } from './auth.js';
import { readFx } from './fx.js';
import { newToken, personKey, cleanSlug } from './iouShare.js';
import { sendFile } from './iouFiles.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status, expose: true });
const isUuid = (s) => typeof s === 'string' && /^[0-9a-f-]{36}$/i.test(s);
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const r2 = (n) => Math.round(n * 100) / 100;
const cents = (n) => Math.round(Number(n) * 100);
const paidOf = (o) => r2((o.repaid || []).reduce((s, x) => s + (Number(x.amount) || 0), 0));
const bangkokToday = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
const text = (s, n) => { const t = typeof s === 'string' ? s.replace(/[<>]/g, '').trim().slice(0, n) : ''; return t || null; };

/* ---------- IDs ---------- */

// Project code: A-Z and 0-9, up to 8 ("CN69"). From the name when none is typed; TRIP for a Thai-only name.
export const cleanCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]+/g, '').slice(0, 8);
export const codeFrom = (name) => cleanCode(name).slice(0, 6) || 'TRIP';
// A member's ID: the project code, then their name in capitals ("CN69-NAN"), or a number for a
// Thai-only name. Never the same as another member's in the project.
export function memberIdFor(code, person, taken, typed) {
  const word = cleanCode(typed ? String(typed).replace(new RegExp(`^${code}-`, 'i'), '') : cleanSlug(person)).slice(0, 10);
  const base = `${code}-${word || 'M'}`;
  if (word && !taken.has(base)) return base;
  for (let i = word ? 2 : 1; i < 1000; i++) if (!taken.has(`${base}${i}`)) return `${base}${i}`;
  return `${base}${Date.now() % 100000}`;
}
export const memberPath = (m) => (m.token ? `/split/${m.member_id}-${m.token}` : null);

/* ---------- Dividing a cost ----------
   Worked out in the slip's currency when there is one (fx.amt), else in baht, to the satang.
   The satang left over from rounding go to me when I share the cost, else to the first member.
   Each part in baht is its share of the baht amount, and those add up to it exactly.
   input by method:
     equal: { members: [id, …] }            everyone listed pays the same
     ratio: { weights: { id: n, … } }       parts in proportion (a couple = 2)
     exact: { amounts: { id: n, … } }       typed amounts in the cost's currency; must add up
     one:   { member: id }                  one person pays it all */
export function splitShares(method, input, total, fxAmt, members) {
  const ids = new Set(members.map((m) => m.id));
  const me = members.find((m) => m.is_me);
  const inCur = fxAmt > 0 ? fxAmt : total;
  const T = cents(inCur);
  let parts = []; // [[member, cents in cur]]
  if (method === 'one') {
    if (!ids.has(input.member)) throw bad('bad_member');
    parts = [[input.member, T]];
  } else if (method === 'exact') {
    const a = input.amounts || {};
    parts = Object.keys(a).filter((k) => ids.has(k) && cents(a[k]) > 0).map((k) => [k, cents(a[k])]);
    if (!parts.length) throw bad('no_members');
    if (parts.reduce((s, p) => s + p[1], 0) !== T) throw bad('exact_mismatch');
  } else {
    const w = method === 'ratio' ? input.weights || {} : Object.fromEntries((Array.isArray(input.members) ? input.members : []).map((k) => [k, 1]));
    const ws = Object.keys(w).filter((k) => ids.has(k) && Number(w[k]) > 0).map((k) => [k, Math.min(Number(w[k]), 1000)]);
    if (!ws.length) throw bad('no_members');
    const sum = ws.reduce((s, p) => s + p[1], 0);
    parts = ws.map(([k, n]) => [k, Math.floor((T * n) / sum)]);
    const first = parts.find((p) => me && p[0] === me.id) || parts[0];
    first[1] += T - parts.reduce((s, p) => s + p[1], 0);
  }
  // Baht for each part: a share of the baht total, the rounding left over on the same member as above.
  const B = cents(total);
  const out = parts.map(([member, c]) => ({ member, c, b: T ? Math.floor((B * c) / T) : 0 }));
  const lead = out.find((p) => me && p.member === me.id) || out[0];
  lead.b += B - out.reduce((s, p) => s + p.b, 0);
  return out.filter((p) => p.c > 0).map((p) => ({ member: p.member, amount: p.b / 100, ...(fxAmt > 0 ? { fx: p.c / 100 } : {}) }));
}

// The form's input kept as given, only for members of this project.
function readInput(method, b, ids) {
  const keep = (o) => Object.fromEntries(Object.entries(o && typeof o === 'object' ? o : {}).filter(([k, v]) => ids.has(k) && Number(v) > 0).map(([k, v]) => [k, Number(v)]));
  if (method === 'one') return { member: String(b.member || '') };
  if (method === 'exact') return { amounts: keep(b.amounts) };
  if (method === 'ratio') return { weights: keep(b.weights) };
  return { members: (Array.isArray(b.members) ? b.members : []).filter((k) => ids.has(k)) };
}

function readCard(c) {
  if (!c || typeof c !== 'object') return null;
  const day = (v) => { const n = Math.floor(Number(v)); return n >= 1 && n <= 31 ? n : null; };
  const name = text(c.name, 60);
  if (!name && !day(c.cutDay)) return null;
  const out = { name: name || 'บัตรเครดิต' };
  if (day(c.cutDay)) out.cutDay = day(c.cutDay);
  if (day(c.dueDay)) out.dueDay = day(c.dueDay);
  if (text(c.billId, 60)) out.billId = text(c.billId, 60);
  return out;
}

/* ---------- Shapes sent to the app ---------- */

const memberOut = (m) => ({
  id: m.id, person: m.person, memberId: m.member_id, isMe: m.is_me, path: memberPath(m) || undefined,
  views: m.views, viewedAt: m.viewed_at || undefined,
});
const itemOut = (r) => ({
  id: r.id, projectId: r.project_id, date: r.date, note: r.note || undefined, amount: Number(r.amount),
  fx: r.fx || undefined, card: r.card || undefined, method: r.method, input: r.input || {}, shares: r.shares || [],
});
const projectOut = (p, members, items) => ({
  id: p.id, name: p.name, icon: p.icon || undefined, code: p.code, start: p.start_date || undefined, end: p.end_date || undefined,
  status: p.status, createdAt: p.created_at,
  members: members.filter((m) => m.project_id === p.id).sort((a, b) => (b.is_me - a.is_me) || a.created_at - b.created_at).map(memberOut),
  items: items.filter((i) => i.project_id === p.id).map(itemOut),
});

async function loadProject(db, id) {
  const p = (await db.query('select * from split_projects where id = $1', [id])).rows[0];
  if (!p) throw bad('not_found', 404);
  const members = (await db.query('select * from split_members where project_id = $1', [id])).rows;
  const items = (await db.query('select * from split_items where project_id = $1 order by date, created_at', [id])).rows;
  return { p, members, items };
}
const ownerName = async (uid) => {
  const u = (await pool.query('select display_name, nickname from users where id = $1', [uid])).rows[0];
  return (u && (u.nickname || u.display_name)) || 'ฉัน';
};
// The ติดเงิน rows of these costs, as the app keeps them (same shape as routes.js iouOut).
const iouOut = (r) => ({
  id: r.id, dir: r.dir, kind: r.kind, person: r.person, amount: Number(r.amount), date: r.date,
  due: r.due || undefined, note: r.note || undefined, repaid: r.repaid || [], card: r.card || undefined,
  fx: r.fx || undefined, roundId: r.round_id || undefined, splitItemId: r.split_item_id || undefined,
});

/* ---------- Owner: /api/splits ---------- */

export const splitRouter = express.Router();
splitRouter.use(requireUser);

splitRouter.get('/', wrap(async (req, res) => {
  const out = await asUser(req.user.id, async (db) => {
    const ps = (await db.query('select * from split_projects order by status, coalesce(start_date, created_at::date) desc')).rows;
    const ms = (await db.query('select * from split_members order by created_at')).rows;
    const is = (await db.query('select * from split_items order by date, created_at')).rows;
    return ps.map((p) => projectOut(p, ms, is));
  });
  res.json({ projects: out });
}));

// PUT /:id { name, icon?, code?, start?, end?, status?, members: [{ id?, person, memberId? }] }
// Creates or changes a project. I am always a member. A member with parts in a cost can't be removed.
splitRouter.put('/:id', rateLimit(300, 60 * 60000), wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('bad_id');
  const b = req.body || {};
  const name = text(b.name, 80);
  if (!name) throw bad('bad_name');
  const code = cleanCode(b.code) || codeFrom(name);
  const start = isDate(b.start) ? b.start : null, end = isDate(b.end) ? b.end : null;
  const icon = typeof b.icon === 'string' && b.icon.trim() && b.icon.length <= 16 && !/[<>"'&]/.test(b.icon) ? b.icon.trim() : null;
  const wanted = (Array.isArray(b.members) ? b.members : []).slice(0, 50)
    .map((m) => ({ id: isUuid(m && m.id) ? m.id : null, person: text(m && m.person, 80), typed: m && m.memberId }))
    .filter((m) => m.person);
  const me = await ownerName(req.user.id);
  const out = await asUser(req.user.id, async (db) => {
    const cur = (await db.query('select * from split_projects where id = $1', [req.params.id])).rows[0];
    if (cur) {
      await db.query(
        `update split_projects set name = $2, icon = $3, code = $4, start_date = $5, end_date = $6,
           status = $7, updated_at = now() where id = $1`,
        [cur.id, name, icon, code, start, end, b.status === 'done' ? 'done' : b.status === 'open' ? 'open' : cur.status]);
    } else {
      await db.query('insert into split_projects (id, name, icon, code, start_date, end_date) values ($1, $2, $3, $4, $5, $6)',
        [req.params.id, name, icon, code, start, end]);
    }
    const had = (await db.query('select * from split_members where project_id = $1 order by created_at', [req.params.id])).rows;
    if (!had.some((m) => m.is_me)) {
      had.push((await db.query(
        'insert into split_members (project_id, person, member_id, is_me) values ($1, $2, $3, true) returning *',
        [req.params.id, me, memberIdFor(code, me, new Set(had.map((m) => m.member_id)), cleanSlug(me) ? null : 'ME')])).rows[0]);
    }
    const items = (await db.query('select shares from split_items where project_id = $1', [req.params.id])).rows;
    const used = new Set(items.flatMap((i) => (i.shares || []).map((s) => s.member)));
    // Match by id, else by name, so the same person is never added twice.
    const keepIds = new Set(had.filter((m) => m.is_me).map((m) => m.id));
    const plan = [];
    for (const w of wanted) {
      const m = had.find((x) => !x.is_me && (w.id ? x.id === w.id : personKey(x.person) === personKey(w.person)));
      if (m && keepIds.has(m.id)) continue;
      if (!m && plan.some((x) => !x.m && personKey(x.w.person) === personKey(w.person))) continue;
      if (m) keepIds.add(m.id);
      plan.push({ m, w });
    }
    for (const m of had) if (!keepIds.has(m.id) && used.has(m.id)) throw bad('member_in_use');
    const gone = had.filter((m) => !keepIds.has(m.id));
    if (gone.length) await db.query('delete from split_members where id = any($1::uuid[])', [gone.map((m) => m.id)]);
    const taken = new Set(had.filter((m) => keepIds.has(m.id)).map((m) => m.member_id));
    for (const { m, w } of plan) {
      if (m) {
        let mid = m.member_id;
        // A typed ID, or the code changed: the ID follows (the link's token stays the same).
        const want = w.typed ? memberIdFor(code, w.person, new Set([...taken].filter((x) => x !== m.member_id)), w.typed)
          : !m.member_id.startsWith(`${code}-`) ? memberIdFor(code, w.person, new Set([...taken].filter((x) => x !== m.member_id))) : mid;
        if (want !== mid) { taken.delete(mid); mid = want; taken.add(mid); }
        // A renamed member: their ติดเงิน rows from this project follow the new name.
        if (m.person !== w.person) {
          await db.query(
            `update ious set person = $2, updated_at = now() where split_item_id in (select id from split_items where project_id = $3)
               and lower(btrim(person)) = $1`, [personKey(m.person), w.person, req.params.id]);
        }
        await db.query('update split_members set person = $2, member_id = $3 where id = $1', [m.id, w.person, mid]);
      } else {
        const mid = memberIdFor(code, w.person, taken, w.typed);
        taken.add(mid);
        await db.query('insert into split_members (project_id, person, member_id, token) values ($1, $2, $3, $4)',
          [req.params.id, w.person, mid, newToken()]);
      }
    }
    // My own ID follows the code too.
    const mine = had.find((m) => m.is_me);
    if (mine && !mine.member_id.startsWith(`${code}-`)) {
      await db.query('update split_members set member_id = $2 where id = $1', [mine.id, memberIdFor(code, me, taken, cleanSlug(me) ? null : 'ME')]);
    }
    const { p, members, items: its } = await loadProject(db, req.params.id);
    return projectOut(p, members, its);
  });
  res.json({ ok: true, project: out });
}));

// DELETE /:id: the project and its costs go; their ติดเงิน rows stay as ordinary ones.
splitRouter.delete('/:id', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('bad_id');
  await asUser(req.user.id, (db) => db.query('delete from split_projects where id = $1', [req.params.id]));
  res.json({ ok: true });
}));

// POST /:id/members/:mid/renew: a new link for one member; the old one stops at once.
splitRouter.post('/:id/members/:mid/renew', wrap(async (req, res) => {
  if (!isUuid(req.params.id) || !isUuid(req.params.mid)) throw bad('bad_id');
  const m = await asUser(req.user.id, async (db) => (await db.query(
    'update split_members set token = $3, views = 0, viewed_at = null where id = $2 and project_id = $1 and not is_me returning *',
    [req.params.id, req.params.mid, newToken()])).rows[0]);
  if (!m) throw bad('not_found', 404);
  res.json({ ok: true, member: memberOut(m) });
}));

// Bring the ติดเงิน rows of one cost in line with its shares: one row per member other than me.
// A row already paid back can't go below what was paid, or go away.
async function syncIous(db, item, members) {
  const byId = new Map(members.map((m) => [m.id, m]));
  const rows = (await db.query('select * from ious where split_item_id = $1 for update', [item.id])).rows;
  const want = (item.shares || []).filter((s) => byId.get(s.member) && !byId.get(s.member).is_me);
  const out = [];
  const keep = new Set();
  for (const s of want) {
    const m = byId.get(s.member);
    const o = rows.find((x) => !keep.has(x.id) && personKey(x.person) === personKey(m.person));
    const fx = item.fx && s.fx ? { ...item.fx, amt: s.fx } : null;
    if (o) {
      keep.add(o.id);
      if (paidOf(o) > s.amount + 0.001) throw bad('below_repaid');
      out.push((await db.query(
        `update ious set person = $2, amount = $3, date = $4, note = $5, card = $6::jsonb, fx = $7::jsonb, updated_at = now()
         where id = $1 returning *`,
        [o.id, m.person, s.amount, item.date, item.note, item.card && JSON.stringify(item.card), fx && JSON.stringify(fx)])).rows[0]);
    } else {
      out.push((await db.query(
        `insert into ious (id, dir, kind, person, amount, date, note, card, fx, split_item_id)
         values (gen_random_uuid(), 'owed', 'advance', $1, $2, $3, $4, $5::jsonb, $6::jsonb, $7) returning *`,
        [m.person, s.amount, item.date, item.note, item.card && JSON.stringify(item.card), fx && JSON.stringify(fx), item.id])).rows[0]);
    }
  }
  const drop = rows.filter((o) => !keep.has(o.id));
  if (drop.some((o) => paidOf(o) > 0)) throw bad('has_repaid');
  if (drop.length) await db.query('delete from ious where id = any($1::uuid[])', [drop.map((o) => o.id)]);
  return { ious: out.map(iouOut), removed: drop.map((o) => o.id) };
}

// PUT /:id/items/:itemId { date, note?, amount (baht), fx?, card?, method, members|weights|amounts|member }
splitRouter.put('/:id/items/:itemId', rateLimit(600, 60 * 60000), wrap(async (req, res) => {
  if (!isUuid(req.params.id) || !isUuid(req.params.itemId)) throw bad('bad_id');
  const b = req.body || {};
  if (!isDate(b.date)) throw bad('bad_date');
  const amount = r2(Number(b.amount));
  if (!(amount > 0) || amount > 1e11) throw bad('bad_amount');
  const fx = readFx(b.fx);
  const method = ['equal', 'ratio', 'exact', 'one'].includes(b.method) ? b.method : 'equal';
  const card = readCard(b.card);
  const out = await asUser(req.user.id, async (db) => {
    const p = (await db.query('select * from split_projects where id = $1', [req.params.id])).rows[0];
    if (!p) throw bad('not_found', 404);
    const members = (await db.query('select * from split_members where project_id = $1', [p.id])).rows;
    const input = readInput(method, b, new Set(members.map((m) => m.id)));
    const shares = splitShares(method, input, amount, fx ? fx.amt : 0, members);
    const other = (await db.query('select project_id from split_items where id = $1', [req.params.itemId])).rows[0];
    if (other && other.project_id !== p.id) throw bad('not_found', 404);
    const item = (await db.query(
      `insert into split_items (id, project_id, date, note, amount, fx, card, method, input, shares)
       values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9::jsonb, $10::jsonb)
       on conflict (id) do update set date = excluded.date, note = excluded.note, amount = excluded.amount, fx = excluded.fx,
         card = excluded.card, method = excluded.method, input = excluded.input, shares = excluded.shares, updated_at = now()
       returning *`,
      [req.params.itemId, p.id, b.date, text(b.note, 300), amount, fx && JSON.stringify(fx), card && JSON.stringify(card),
        method, JSON.stringify(input), JSON.stringify(shares)])).rows[0];
    const sync = await syncIous(db, item, members);
    return { item: itemOut(item), ...sync };
  });
  res.json({ ok: true, ...out });
}));

// DELETE /:id/items/:itemId: the cost and its ติดเงิน rows, unless someone already paid part back.
splitRouter.delete('/:id/items/:itemId', wrap(async (req, res) => {
  if (!isUuid(req.params.id) || !isUuid(req.params.itemId)) throw bad('bad_id');
  const removed = await asUser(req.user.id, async (db) => {
    const rows = (await db.query('select * from ious where split_item_id = $1 for update', [req.params.itemId])).rows;
    if (rows.some((o) => paidOf(o) > 0)) throw bad('has_repaid');
    await db.query('delete from ious where split_item_id = $1', [req.params.itemId]);
    await db.query('delete from split_items where id = $1 and project_id = $2', [req.params.itemId, req.params.id]);
    return rows.map((o) => o.id);
  });
  res.json({ ok: true, removed });
}));

// POST /:id/adopt { ids }: ติดเงิน rows someone already owes me move into the project as costs
// that person pays in full (method 'one'), the row itself unchanged. Unknown people join as members.
splitRouter.post('/:id/adopt', rateLimit(120, 60 * 60000), wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('bad_id');
  const ids = Array.isArray((req.body || {}).ids) ? [...new Set(req.body.ids.filter(isUuid))].slice(0, 300) : [];
  if (!ids.length) throw bad('no_items');
  const out = await asUser(req.user.id, async (db) => {
    const p = (await db.query('select * from split_projects where id = $1', [req.params.id])).rows[0];
    if (!p) throw bad('not_found', 404);
    const members = (await db.query('select * from split_members where project_id = $1', [p.id])).rows;
    const rows = (await db.query("select * from ious where id = any($1::uuid[]) and dir = 'owed' and split_item_id is null for update", [ids])).rows;
    const moved = [];
    for (const o of rows) {
      let m = members.find((x) => !x.is_me && personKey(x.person) === personKey(o.person));
      if (!m) {
        m = (await db.query('insert into split_members (project_id, person, member_id, token) values ($1, $2, $3, $4) returning *',
          [p.id, o.person.trim(), memberIdFor(p.code, o.person, new Set(members.map((x) => x.member_id))), newToken()])).rows[0];
        members.push(m);
      }
      const fx = o.fx && o.fx.cur ? o.fx : null;
      const shares = [{ member: m.id, amount: Number(o.amount), ...(fx ? { fx: Number(fx.amt) } : {}) }];
      const item = (await db.query(
        `insert into split_items (id, project_id, date, note, amount, fx, card, method, input, shares)
         values (gen_random_uuid(), $1, $2, $3, $4, $5::jsonb, $6::jsonb, 'one', $7::jsonb, $8::jsonb) returning *`,
        [p.id, o.date, o.note, o.amount, fx && JSON.stringify(fx), o.card && JSON.stringify(o.card), JSON.stringify({ member: m.id }), JSON.stringify(shares)])).rows[0];
      moved.push(iouOut((await db.query('update ious set split_item_id = $2 where id = $1 returning *', [o.id, item.id])).rows[0]));
    }
    const { p: pp, members: ms, items } = await loadProject(db, p.id);
    return { project: projectOut(pp, ms, items), ious: moved };
  });
  res.json({ ok: true, ...out });
}));

/* ---------- Public: /api/split-public/:token ---------- */

// What one member sees: the project, their ID, and for each cost they share, the whole amount,
// how many shared it, their part and what is left of it. Nothing about the other members.
export function memberView({ project, member, owner, items, rows, files = [], promptpay = null, today }) {
  const mine = [];
  for (const it of items) {
    const s = (it.shares || []).find((x) => x.member === member.id);
    if (!s) continue;
    const o = rows.find((r) => r.split_item_id === it.id);
    const part = Number(s.amount);
    const l = o ? Math.max(0, r2(Math.min(part, Number(o.amount)) - paidOf(o))) : 0;
    const x = {
      id: it.id, date: it.date, note: it.note || 'ค่าใช้จ่าย', total: Number(it.amount), people: (it.shares || []).length,
      method: it.method, share: part, left: l, paid: r2(part - l),
    };
    if (it.fx && s.fx) x.fx = { cur: it.fx.cur, total: Number(it.fx.amt), share: Number(s.fx), left: part ? r2((Number(s.fx) * l) / part) : 0, rate: it.fx.rate, fee: it.fx.fee || undefined };
    if (it.card && it.card.name) x.card = it.card.name;
    if (!o) x.removed = true;
    else if (!(l > 0)) x.paidOn = (o.repaid || []).reduce((m, r) => (r.date > m ? r.date : m), '') || undefined;
    const fs = o ? files.filter((f) => f.iou_ids.includes(o.id)) : [];
    if (fs.length) x.files = fs.map((f) => ({ id: f.id, kind: f.kind, name: f.name, type: f.type, size: f.size }));
    mine.push(x);
  }
  mine.sort((a, b) => a.date.localeCompare(b.date));
  const shown = mine.filter((x) => !x.removed);
  return {
    project: { name: project.name, icon: project.icon || null, code: project.code, start: project.start_date || null, end: project.end_date || null, done: project.status === 'done' },
    member: { id: member.member_id, person: member.person },
    owner: { name: owner },
    total: r2(shown.reduce((t, x) => t + x.share, 0)),
    left: r2(shown.reduce((t, x) => t + x.left, 0)),
    paid: r2(shown.reduce((t, x) => t + x.paid, 0)),
    items: shown,
    promptpay,
    today,
  };
}

export function memberCsv(v) {
  const q = (s) => { const t = String(s == null ? '' : s); return /[",\n\r]/.test(t) || /^[=+\-@]/.test(t) ? `"${(/^[=+\-@]/.test(t) ? "'" : '') + t.replace(/"/g, '""')}"` : t; };
  const lines = [['โปรเจกต์', 'ID', 'วันที่', 'รายการ', 'ยอดเต็ม (บาท)', 'หารกี่คน', 'ส่วนของฉัน (บาท)', 'สกุลเงินเดิม', 'ส่วนของฉัน (สกุลเดิม)', 'จ่ายแล้ว (บาท)', 'คงค้าง (บาท)', 'จ่ายให้']];
  for (const x of v.items) {
    lines.push([v.project.name, v.member.id, x.date, x.note, x.total.toFixed(2), x.people, x.share.toFixed(2), x.fx ? x.fx.cur : '', x.fx ? x.fx.share.toFixed(2) : '', x.paid.toFixed(2), x.left.toFixed(2), v.owner.name]);
  }
  lines.push(['', '', '', 'รวม', '', '', v.total.toFixed(2), '', '', v.paid.toFixed(2), v.left.toFixed(2), '']);
  return '\ufeff' + lines.map((l) => l.map(q).join(',')).join('\r\n') + '\r\n';
}

const loadMember = async (token) => {
  if (!/^[a-zA-Z0-9]{13}$/.test(token)) return null;
  return (await pool.query('select * from split_members where token = $1 and not is_me', [token])).rows[0] || null;
};

export const publicSplitRouter = express.Router();
publicSplitRouter.get('/:token', rateLimit(120, 60 * 60000), wrap(async (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
  const m = /^([a-zA-Z0-9]{13})(\.csv)?$/.exec(String(req.params.token || ''));
  const member = m && (await loadMember(m[1]));
  if (!member) throw bad('not_found', 404);
  const project = (await pool.query('select * from split_projects where id = $1', [member.project_id])).rows[0];
  if (!project) throw bad('not_found', 404);
  const items = (await pool.query('select * from split_items where project_id = $1 order by date, created_at', [project.id])).rows;
  const rows = (await pool.query(
    'select id, amount, repaid, split_item_id from ious where owner_id = $1 and split_item_id = any($2::uuid[]) and lower(btrim(person)) = $3',
    [member.owner_id, items.map((i) => i.id), personKey(member.person)])).rows;
  const files = rows.length ? (await pool.query(
    'select id, iou_ids, kind, name, type, size from iou_files where owner_id = $1 and iou_ids && $2::uuid[] order by created_at',
    [member.owner_id, rows.map((o) => o.id)])).rows : [];
  const share = (await pool.query('select promptpay from iou_shares where owner_id = $1 and person_key = $2', [member.owner_id, personKey(member.person)])).rows[0];
  const v = memberView({ project, member, owner: await ownerName(member.owner_id), items, rows, files, promptpay: (share && share.promptpay) || null, today: bangkokToday() });
  if (m[2]) {
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${`${member.member_id}.csv`.replace(/[^\w.-]/g, '_')}"` });
    return res.send(memberCsv(v));
  }
  if (req.query.preview !== '1') await pool.query('update split_members set views = views + 1, viewed_at = now() where id = $1', [member.id]);
  res.json(v);
}));

// One receipt, only if it is on one of this member's parts.
publicSplitRouter.get('/:token/files/:id', rateLimit(300, 60 * 60000), wrap(async (req, res) => {
  res.set({ 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
  const member = await loadMember(String(req.params.token || ''));
  if (!member || !isUuid(req.params.id)) throw bad('not_found', 404);
  const f = (await pool.query(
    `select f.* from iou_files f where f.id = $1 and f.owner_id = $2 and exists (
       select 1 from ious o join split_items i on i.id = o.split_item_id
        where o.id = any(f.iou_ids) and o.owner_id = $2 and i.project_id = $3 and lower(btrim(o.person)) = $4)`,
    [req.params.id, member.owner_id, member.project_id, personKey(member.person)])).rows[0];
  if (!f) throw bad('not_found', 404);
  await sendFile(res, member.owner_id, f, req.query.dl === '1');
}));
