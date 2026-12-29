// ติดเงิน receipts and "paid" ticks (migrations/054_iou_files.sql). The owner attaches files
// to items in the app and can mark several items paid at once with one slip for all of them.
// The share link (iouShare.js) lists each item's files and streams them by id.
import crypto from 'node:crypto';
import express from 'express';
import { asUser } from './db.js';
import { requireUser, rateLimit } from './auth.js';
import { putReceipt, getObject, deleteObject } from './storage.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status, expose: true });
const isUuid = (s) => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));

export const IOU_FILE_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/heic'];
export const IOU_FILE_MAX = 10 * 1024 * 1024;
export const fileKey = (ownerId, id) => `${ownerId}/ious/files/${id}`;
// A name safe to show and to download as: no paths, no control or markup characters.
export const cleanName = (s, type) => {
  const n = String(s || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f<>"]/g, '').trim().slice(0, 100);
  return n || (type === 'application/pdf' ? 'ใบเสร็จ.pdf' : 'ใบเสร็จ.jpg');
};
export const fileOut = (r) => ({ id: r.id, iouIds: r.iou_ids, kind: r.kind, name: r.name, type: r.type, size: r.size, createdAt: r.created_at });

// Stream a stored file, inline (PDF / image viewer) with a download name.
export async function sendFile(res, ownerId, f, download) {
  const obj = await getObject(fileKey(ownerId, f.id));
  if (!obj) throw bad('not_found', 404);
  const ascii = f.name.replace(/[^\x20-\x7e]/g, '_');
  res.set({
    'Content-Type': f.type, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(f.name)}`,
  });
  if (obj.ContentLength) res.set('Content-Length', String(obj.ContentLength));
  obj.Body.pipe(res);
}

const left = (o) => Math.max(0, Math.round((Number(o.amount) - (o.repaid || []).reduce((s, x) => s + (Number(x.amount) || 0), 0)) * 100) / 100);
const iouOut = (r) => ({
  id: r.id, dir: r.dir, kind: r.kind, person: r.person, amount: r.amount, date: r.date,
  due: r.due || undefined, note: r.note || undefined, repaid: r.repaid || [], card: r.card || undefined,
  fx: r.fx || undefined, roundId: r.round_id || undefined,
});

export const iouFilesRouter = express.Router();
iouFilesRouter.use(requireUser);

iouFilesRouter.get('/', wrap(async (req, res) => {
  const rows = await asUser(req.user.id, async (db) => (await db.query('select * from iou_files order by created_at')).rows);
  res.json({ files: rows.map(fileOut) });
}));

// POST /api/iou-files?ious=<id>,<id>&kind=receipt|slip&name=<file name>, body = the file.
iouFilesRouter.post('/', rateLimit(200, 60 * 60000), express.raw({ type: () => true, limit: '11mb' }), wrap(async (req, res) => {
  const type = String(req.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!IOU_FILE_TYPES.includes(type)) throw bad('bad_type');
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw bad('bad_file');
  if (req.body.length > IOU_FILE_MAX) throw bad('too_large', 413);
  const ids = [...new Set(String(req.query.ious || '').split(',').filter(isUuid))].slice(0, 100);
  if (!ids.length) throw bad('bad_ious');
  const kind = req.query.kind === 'slip' ? 'slip' : 'receipt';
  const id = crypto.randomUUID();
  const row = await asUser(req.user.id, async (db) => {
    const mine = (await db.query('select id from ious where id = any($1::uuid[])', [ids])).rows.map((r) => r.id);
    if (mine.length !== ids.length) throw bad('bad_ious');
    await putReceipt(fileKey(req.user.id, id), req.body, type);
    return (await db.query(
      'insert into iou_files (id, iou_ids, kind, name, type, size) values ($1, $2::uuid[], $3, $4, $5, $6) returning *',
      [id, ids, kind, cleanName(req.query.name, type), type, req.body.length])).rows[0];
  });
  res.json({ ok: true, file: fileOut(row) });
}));

iouFilesRouter.get('/:id', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  const f = await asUser(req.user.id, async (db) => (await db.query('select * from iou_files where id = $1', [req.params.id])).rows[0]);
  if (!f) throw bad('not_found', 404);
  await sendFile(res, req.user.id, f, req.query.dl === '1');
}));

iouFilesRouter.delete('/:id', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('bad_id');
  const f = await asUser(req.user.id, async (db) => (await db.query('delete from iou_files where id = $1 returning id', [req.params.id])).rows[0]);
  if (f) await deleteObject(fileKey(req.user.id, f.id)).catch(() => {});
  res.json({ ok: true });
}));

// POST /api/iou-pay { ids, date }: each of these items is paid back in full on that date.
// One repaid entry per item, all sharing a payId so the app can show them as one payment.
export const iouPayRouter = express.Router();
iouPayRouter.use(requireUser);
iouPayRouter.post('/', rateLimit(120, 60 * 60000), wrap(async (req, res) => {
  const b = req.body || {};
  const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).filter(isUuid))].slice(0, 100);
  if (!ids.length) throw bad('bad_ious');
  const date = isDate(b.date) ? b.date : new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
  const payId = crypto.randomUUID();
  const out = await asUser(req.user.id, async (db) => {
    const rows = (await db.query('select * from ious where id = any($1::uuid[]) for update', [ids])).rows;
    if (rows.length !== ids.length) throw bad('bad_ious');
    const done = [];
    for (const o of rows) {
      const l = left(o);
      if (!(l > 0)) { done.push(o); continue; }
      const repaid = [...(o.repaid || []), { id: crypto.randomUUID(), date, amount: l, payId }];
      done.push((await db.query('update ious set repaid = $2::jsonb, updated_at = now() where id = $1 returning *', [o.id, JSON.stringify(repaid)])).rows[0]);
    }
    return done;
  });
  res.json({ ok: true, payId, ious: out.map(iouOut) });
}));
