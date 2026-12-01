// Accounting API for account.centel.app, mounted at /api/acc. Every request about a
// business runs as app_user (asUser), so the row level security in
// migrations/032_accounting.sql keeps each person inside their own businesses.
import crypto from 'node:crypto';
import express from 'express';
import { pool, asUser } from '../db.js';
import { requireUser, rateLimit } from '../auth.js';
import { putReceipt, receiptUrl, storageEnabled } from '../storage.js';
import {
  DEFAULT_ACCOUNTS, DEFAULT_PREFIX, DOC_TYPES, computeTotals, postingsFor, balanced, counterKey, docNumber,
} from './ledger.js';
import { report, REPORTS, purchaseVatState, vatSales, vatPurchase, vatPp36 } from './reports.js';
import { readPurchaseDoc } from './ai.js';
import { CATS } from './cats.js';
import { mountUsers, guard, permsOf, inviteInfo, issuerOf } from './users.js';
import { mountCentel, startReminderJob } from './centel.js';
import { ACC_BASE, MCP_PATH } from '../oauth.js';
import { CC_KINDS, DEFAULT_BASE, ccChanged, ccFetch, cleanBase, cleanKey, docLink, reportFor, sinceMonth, toDocBody, venueContact } from './capcourt.js';
import * as SC from './slipcheck.js';
import * as BL from './billing.js';

const router = express.Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status, expose: true });
const isUuid = (s) => typeof s === 'string' && /^[0-9a-f-]{36}$/i.test(s);
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const str = (v, max = 200) => (v == null || String(v).trim() === '' ? null : String(v).trim().slice(0, max));
const num = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : 0);
const LOGO = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/;
const image = (v, max) => (typeof v === 'string' && v.length < max && LOGO.test(v) ? v : null);
// PromptPay: a 10-digit mobile number, 13-digit tax / citizen ID or 15-digit e-wallet ID.
const promptPayId = (v) => {
  const d = String(v ?? '').replace(/\D/g, '');
  return (d.length === 10 && d[0] === '0') || d.length === 13 || d.length === 15 ? d : null;
};
const bangkokToday = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);

/* ---------- Public document link (no sign-in) ---------- */

router.get('/public/:token', rateLimit(300, 60 * 60000), wrap(async (req, res) => {
  const token = String(req.params.token);
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) throw bad('not_found', 404);
  const d = (await pool.query('select * from acc_docs where public_token = $1', [token])).rows[0];
  if (!d) throw bad('not_found', 404);
  const b = (await pool.query('select * from acc_businesses where id = $1', [d.business_id])).rows[0];
  const ref = d.ref_id ? (await pool.query('select type, number, date from acc_docs where id = $1', [d.ref_id])).rows[0] : null;
  const business = publicBusiness(b);
  // The person who issued the document signs it with their own signature when they have one.
  if (b.settings?.signAuto) {
    const sig = (await issuerOf(d.created_by))?.signature;
    if (sig) business.signature = sig;
  }
  res.set('Cache-Control', 'no-store').json({ doc: publicDoc(d, ref), business });
}));

// The customer pays an invoice with a transfer slip (from the public link, or a connected system
// such as a CapCourt venue's back office, which forwards it with the link's token). Slip2Go reads it
// (slipcheck.js); when amount, receiver and date match and the transfer was never used before, the
// receipt is issued at once as the person who issued the invoice, so the invoice turns paid (and
// CapCourt hears of it). Anything else stays on the invoice (slip_checks) for the business to check.
router.post('/public/:token/slip', rateLimit(30, 60 * 60000), wrap(async (req, res) => {
  const token = String(req.params.token);
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) throw bad('not_found', 404);
  const d0 = (await pool.query('select * from acc_docs where public_token = $1', [token])).rows[0];
  if (!d0 || d0.type !== 'IV') throw bad('not_found', 404);
  if (d0.status === 'void') throw bad('doc_void', 409);
  if (d0.status === 'paid') throw bad('already_received', 409);
  const mediaType = ['image/jpeg', 'image/png', 'image/webp'].includes(req.body?.mediaType) ? req.body.mediaType : null;
  const data = typeof req.body?.data === 'string' ? req.body.data.replace(/^data:[^,]*,/, '') : '';
  if (!mediaType || !data || !/^[A-Za-z0-9+/]+=*$/.test(data)) throw bad('bad_file');
  const buf = Buffer.from(data, 'base64');
  if (buf.length > 6 * 1024 * 1024) throw bad('too_large', 413);
  if (!storageEnabled) throw bad('storage_disabled', 503);
  const key = `acc/${d0.business_id}/slip-${crypto.randomUUID()}.${mediaType.split('/')[1]}`;
  await putReceipt(key, buf, mediaType);
  const via = ['capcourt', 'link'].includes(req.body?.via) ? req.body.via : 'link';
  const entry = { at: new Date().toISOString(), key, name: str(req.body?.name, 120), via };

  // Read the slip (outside any transaction: it can take seconds).
  const apiKey = SC.slipKey();
  const read = apiKey ? await SC.readSlip({ apiKey, image: `data:${mediaType};base64,${data}` }) : { ok: false, code: 'off', message: 'ยังไม่ได้เปิดระบบตรวจสลิปอัตโนมัติ' };
  const b = (await pool.query('select * from acc_businesses where id = $1', [d0.business_id])).rows[0];
  const accounts = (await pool.query('select code, sys, bank, active from acc_accounts where business_id = $1', [d0.business_id])).rows;
  let check = read.ok
    ? SC.judge(read.slip, d0, SC.receiversOf(b, accounts))
    : { status: 'error', reason: read.code, message: `${read.message} · รอกิจการตรวจสอบ` };

  // The person who issued the invoice issues the receipt (their rights apply); when they can no
  // longer issue sales documents the slip waits on the invoice for the business to approve.
  const save = async (db, doc, receipt) => {
    const list = [...(doc.slip_checks || []), { ...entry, ...check }].slice(-20);
    await db.query('update acc_docs set slip_checks = $2 where id = $1', [doc.id, JSON.stringify(list)]);
    return { receipt };
  };
  const noIssuer = () => { check = { ...check, status: 'error', reason: 'no_issuer', message: 'สลิปถูกต้อง แต่ออกใบเสร็จอัตโนมัติไม่ได้ · รอกิจการยืนยัน' }; };
  const issuer = d0.created_by;
  let out = null;
  if (issuer) {
    out = await asUser(issuer, async (db) => {
      const doc = (await db.query('select * from acc_docs where id = $1 for update', [d0.id])).rows[0];
      if (!doc) return null; // no longer a member: RLS hides the invoice
      if (check.status === 'approved') {
        const used = (await db.query(
          `select number from acc_docs where business_id = $1 and id <> $2 and status <> 'void'
             and (slip_checks @> $3::jsonb or (type = 'RE' and pay->>'ref' = $4)) limit 1`,
          [doc.business_id, doc.id, JSON.stringify([{ transRef: check.transRef, status: 'approved' }]), check.transRef])).rows[0];
        if (used || (doc.slip_checks || []).some((x) => x.status === 'approved' && x.transRef === check.transRef)) {
          check = { ...check, status: 'duplicate', reason: 'duplicate_slip', message: `สลิปนี้เคยใช้ชำระ${used ? ` ${used.number}` : 'ไปแล้ว'} ใช้ซ้ำไม่ได้` };
        }
      }
      if (check.status === 'approved' && doc.status !== 'open') {
        check = { ...check, status: 'mismatch', reason: doc.status === 'paid' ? 'already_paid' : 'doc_void', message: doc.status === 'paid' ? 'ใบแจ้งหนี้นี้ชำระแล้ว' : 'ใบแจ้งหนี้นี้ถูกยกเลิก' };
      }
      if (check.status !== 'approved') return save(db, doc, null);
      const bz = (await db.query(
        'select b.*, m.role, m.perms from acc_businesses b join acc_members m on m.business_id = b.id and m.user_id = app_uid() and not m.disabled where b.id = $1',
        [doc.business_id])).rows[0];
      if (!bz || permsOf(bz.role, bz.perms).sales < 2) { noIssuer(); return save(db, doc, null); }
      const rq = { user: { id: issuer }, biz: bz };
      await db.query('savepoint re');
      try {
        const acc = await accountsOf(db, doc.business_id);
        const day = SC.slipDay(read.slip);
        const r = await buildDoc(db, rq, {
          type: 'RE', ref_id: doc.id, date: day,
          pay: {
            account: SC.payAccountFor(read.slip, acc.rows, acc.sys), date: day, method: 'transfer',
            bank: str(check.bank, 120), ref: str(check.transRef, 60), note: 'ตรวจสลิปอัตโนมัติ (Slip2Go)',
            slips: [{ key, name: entry.name || 'สลิปการโอน' }],
          },
        }, null);
        const prefix = bz.settings?.prefixes?.RE || DEFAULT_PREFIX.RE;
        const number = await nextNumber(db, doc.business_id, prefix, r.date);
        const row = (await db.query(
          `insert into acc_docs (business_id, number, created_by, public_token, ${COLS.join(', ')})
           values ($1, $2, app_uid(), $3, ${COLS.map((_, i) => `$${i + 4}`).join(', ')}) returning *`,
          [doc.business_id, number, crypto.randomBytes(24).toString('base64url'), ...COLS.map((k) => val(k, r[k]))])).rows[0];
        await afterSave(db, rq, row);
        check.receipt = row.number;
        return save(db, doc, { number: row.number, url: docLink(row.public_token) });
      } catch (e) {
        await db.query('rollback to savepoint re');
        console.error('slip receipt', d0.id, e.message);
        noIssuer();
        return save(db, doc, null);
      }
    });
  }
  if (!out) {
    if (check.status === 'approved') noIssuer();
    const doc = (await pool.query('select id, slip_checks from acc_docs where id = $1', [d0.id])).rows[0];
    out = await save(pool, doc, null);
  }
  if (out.receipt) ccKick(d0.business_id, d0.id).catch(() => {});
  res.set('Cache-Control', 'no-store').json({
    status: check.status, reason: check.reason || null, message: check.message,
    slip: { amount: check.amount ?? null, date: check.date ?? null, receiver: check.receiver || '', bank: check.bank || '' },
    due: SC.due(d0), receipt: out.receipt,
  });
}));

// What an invite link is for, shown on the sign-in page before the person signs in.
router.get('/invite-info/:token', rateLimit(120, 60 * 60000), wrap(async (req, res) => {
  const info = await inviteInfo(String(req.params.token));
  if (!info) throw bad('invite_gone', 404);
  res.set('Cache-Control', 'no-store').json(info);
}));

/* ---------- บิลรายเดือน: the customer's system reads its own bills (billing.js) ---------- */
// No sign-in: the cab_… key names one customer of one business. Read only.

const feedAuth = wrap(async (req, _res, next) => {
  const key = BL.cleanKey(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
  if (!key) throw bad('bad_key', 401);
  const link = (await pool.query(
    `select l.id, l.business_id, l.contact_id, l.plan, l.enabled, b.name as seller, c.name as contact_name, c.archived
     from acc_billing_links l join acc_businesses b on b.id = l.business_id join acc_contacts c on c.id = l.contact_id
     where l.key_hash = $1`, [BL.hashKey(key)])).rows[0];
  if (!link) throw bad('bad_key', 401);
  pool.query('update acc_billing_links set last_used_at = now() where id = $1', [link.id]).catch(() => {});
  req.feed = link;
  next();
});

// Every document the customer is sent has a public link: give one to those that don't yet.
async function feedTokens(docs) {
  for (const d of docs) {
    if (d && !d.public_token) {
      d.public_token = (await pool.query(
        'update acc_docs set public_token = coalesce(public_token, $2) where id = $1 returning public_token',
        [d.id, crypto.randomBytes(24).toString('base64url')])).rows[0].public_token;
    }
  }
}

async function feedDocs(link, id = null) {
  const p = [link.business_id, link.contact_id];
  if (id) p.push(id);
  const docs = (await pool.query(
    `select d.*, (select row_to_json(r) from (select id, number, date, pay, public_token from acc_docs r
                  where r.ref_id = d.id and r.type = 'RE' and r.status <> 'void' order by r.created_at limit 1) r) as receipt
     from acc_docs d where d.business_id = $1 and d.contact_id = $2 and d.type = 'IV' ${id ? 'and d.id = $3' : ''}
     order by d.date desc, d.number desc limit 36`, p)).rows;
  await feedTokens(docs.flatMap((d) => [d, d.receipt]));
  return docs;
}

router.get('/feed/v1/me', rateLimit(600, 60 * 60000), feedAuth, wrap(async (req, res) => {
  const l = req.feed;
  res.set('Cache-Control', 'no-store').json({
    name: l.contact_name, status: l.archived ? 'inactive' : 'active', seller: l.seller,
    plan: { name: l.plan.name, price: Number(l.plan.price).toFixed(2), prices_include_vat: l.plan.price_mode !== 'excl', monthly: l.enabled },
  });
}));

router.get('/feed/v1/invoices', rateLimit(600, 60 * 60000), feedAuth, wrap(async (req, res) => {
  const docs = await feedDocs(req.feed);
  res.set('Cache-Control', 'no-store').json({ invoices: docs.map((d) => BL.feedInvoice(d, { seller: req.feed.seller, receipt: d.receipt })) });
}));

router.get('/feed/v1/invoices/:id', rateLimit(600, 60 * 60000), feedAuth, wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  const [d] = await feedDocs(req.feed, req.params.id);
  if (!d) throw bad('not_found', 404);
  res.set('Cache-Control', 'no-store').json(BL.feedInvoice(d, { seller: req.feed.seller, receipt: d.receipt, detail: true }));
}));

router.use(requireUser);
const tx = (req, fn) => asUser(req.user.id, fn);

/* ---------- Claude / ChatGPT (the MCP server in acc/mcp.js) ---------- */

// The connector address and the AI apps this person connected to the accounting app.
router.get('/ai', wrap(async (req, res) => {
  const apps = (await pool.query(
    `select g.id, c.name, g.scope, g.created_at, g.last_used_at from oauth_grants g join oauth_clients c on c.id = g.client_id
     where g.user_id = $1 and g.revoked_at is null and c.realm = 'acc' order by g.created_at desc`, [req.user.id])).rows;
  res.json({
    url: `${ACC_BASE()}${MCP_PATH}`,
    apps: apps.map((a) => ({ id: a.id, name: a.name, write: String(a.scope || '').split(' ').includes('acc.write'), createdAt: a.created_at, lastUsedAt: a.last_used_at })),
  });
}));

router.delete('/ai/apps/:id', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  const r = await pool.query(
    `update oauth_grants g set revoked_at = now() from oauth_clients c
     where g.id = $1 and g.user_id = $2 and g.revoked_at is null and c.id = g.client_id and c.realm = 'acc'`, [req.params.id, req.user.id]);
  if (r.rowCount) await pool.query('delete from oauth_tokens where grant_id = $1', [req.params.id]);
  res.json({ ok: true });
}));

/* ---------- Businesses ---------- */

router.get('/businesses', wrap(async (req, res) => {
  const rows = await tx(req, async (db) => (await db.query(
    `select b.id, b.name, b.logo, b.tax_id, b.vat_registered, m.role
     from acc_businesses b join acc_members m on m.business_id = b.id and m.user_id = app_uid()
     order by b.created_at`)).rows);
  res.json({ businesses: rows, user: { email: req.user.email, name: req.user.display_name } });
}));

router.post('/businesses', rateLimit(30, 60 * 60000), wrap(async (req, res) => {
  const name = str(req.body.name, 200);
  if (!name) throw bad('bad_name');
  const id = await tx(req, async (db) => {
    const b = (await db.query('select acc_new_business($1) as id', [name])).rows[0].id;
    for (const a of DEFAULT_ACCOUNTS) {
      await db.query('insert into acc_accounts (business_id, code, name, name_en, type, sys) values ($1, $2, $3, $4, $5, $6)',
        [b, a.code, a.name, a.name_en, a.type, a.sys]);
    }
    await db.query(`update acc_businesses set settings = $2 where id = $1`, [b, { prefixes: DEFAULT_PREFIX, fyStart: 1 }]);
    await updateBusiness(db, b, req.body);
    return b;
  });
  res.json({ id });
}));

const biz = express.Router({ mergeParams: true });
router.use('/b/:biz', wrap(async (req, _res, next) => {
  if (!isUuid(req.params.biz)) throw bad('not_found', 404);
  const row = await tx(req, async (db) => (await db.query(
    `select b.*, m.role, m.perms from acc_businesses b join acc_members m on m.business_id = b.id and m.user_id = app_uid()
     where b.id = $1`, [req.params.biz])).rows[0]);
  if (!row) throw bad('not_found', 404);
  row.perms = permsOf(row.role, row.perms);
  req.biz = row;
  await guard(req);
  next();
}), biz);
mountUsers(router, biz, { wrap, rateLimit });
mountCentel(biz, { wrap });

const B = (req) => req.biz.id;

async function updateBusiness(db, id, body) {
  const fields = {
    name: body.name !== undefined ? str(body.name, 200) : undefined,
    name_en: body.name_en !== undefined ? str(body.name_en, 200) : undefined,
    tax_id: body.tax_id !== undefined ? str(String(body.tax_id ?? '').replace(/\D/g, ''), 13) : undefined,
    branch: body.branch !== undefined ? (str(body.branch, 40) || '00000') : undefined,
    address: body.address !== undefined ? str(body.address, 600) : undefined,
    phone: body.phone !== undefined ? str(body.phone, 60) : undefined,
    email: body.email !== undefined ? str(body.email, 200) : undefined,
    website: body.website !== undefined ? str(body.website, 200) : undefined,
    logo: body.logo !== undefined ? image(body.logo, 400000) : undefined,
    signature: body.signature !== undefined ? image(body.signature, 400000) : undefined,
    stamp: body.stamp !== undefined ? image(body.stamp, 400000) : undefined,
    vat_registered: body.vat_registered !== undefined ? !!body.vat_registered : undefined,
  };
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || (k === 'name' && !v)) continue;
    await db.query(`update acc_businesses set ${k} = $2 where id = $1`, [id, v]);
  }
  if (body.settings && typeof body.settings === 'object') {
    const s = body.settings;
    const prefixes = {};
    for (const k of Object.keys(DEFAULT_PREFIX)) {
      const p = String(s.prefixes?.[k] ?? DEFAULT_PREFIX[k]).toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 8);
      prefixes[k] = p || DEFAULT_PREFIX[k];
    }
    const notes = {};
    for (const k of DOC_TYPES) notes[k] = str(s.notes?.[k], 1000);
    const clean = {
      prefixes,
      notes,
      payment: str(s.payment, 600),
      // Payment channels (ช่องทางการเงิน): bank accounts and other ways to pay, e.g. a payment gateway.
      // Active ones are printed on quotations and invoices; the PromptPay ID is where their QR pays into.
      banks: (Array.isArray(s.banks) ? s.banks : []).slice(0, 20).map(cleanChannel).filter(Boolean),
      promptpay: promptPayId(s.promptpay?.id) ? { id: promptPayId(s.promptpay.id), name: str(s.promptpay.name, 200), qr: s.promptpay.qr !== false } : null,
      signer: str(s.signer, 100),
      signerTitle: str(s.signerTitle, 100),
      // เล่มที่ printed on 50 ทวิ certificates (blank = Buddhist year of the payment).
      whtBook: str(s.whtBook, 20),
      // Put the signature and stamp on documents by default (the preview can turn it off per copy).
      signAuto: !!s.signAuto,
      lang: s.lang === 'en' ? 'en' : 'th',
      fyStart: Math.min(12, Math.max(1, Math.floor(Number(s.fyStart) || 1))),
      creditDays: Math.min(365, Math.max(0, Math.floor(Number(s.creditDays) || 30))),
      priceMode: s.priceMode === 'incl' ? 'incl' : 'excl',
      color: /^#[0-9a-f]{6}$/i.test(s.color || '') ? s.color : null,
    };
    await db.query('update acc_businesses set settings = $2 where id = $1', [id, clean]);
  }
}

biz.get('/', wrap(async (req, res) => {
  const out = await tx(req, async (db) => ({
    accounts: (await db.query('select code, name, name_en, type, sys, bank, active from acc_accounts where business_id = $1 order by code', [B(req)])).rows,
    contacts: (await db.query('select * from acc_contacts where business_id = $1 order by name', [B(req)])).rows,
    items: (await db.query('select * from acc_items where business_id = $1 order by name', [B(req)])).rows,
  }));
  const { role, perms, ...business } = req.biz;
  res.json({ business, role, perms, ...out, cats: CATS, ai: !!process.env.ANTHROPIC_API_KEY || !!process.env.ANTHROPIC_AUTH_TOKEN, storage: storageEnabled });
}));

biz.put('/', wrap(async (req, res) => {
  await tx(req, (db) => updateBusiness(db, B(req), req.body || {}));
  res.json({ ok: true });
}));

biz.delete('/', wrap(async (req, res) => {
  if (req.biz.role !== 'owner') throw bad('forbidden', 403);
  if (String(req.body?.confirm || '') !== req.biz.name) throw bad('confirm_name');
  // Journal lines first: their foreign key to the chart of accounts does not cascade.
  const db = await pool.connect();
  try {
    await db.query('begin');
    await db.query('delete from acc_lines where business_id = $1', [B(req)]);
    await db.query('delete from acc_businesses where id = $1', [B(req)]);
    await db.query('commit');
  } catch (e) {
    await db.query('rollback').catch(() => {});
    throw e;
  } finally {
    db.release();
  }
  res.json({ ok: true });
}));

/* ---------- Chart of accounts ---------- */

const TYPES = ['asset', 'liability', 'equity', 'income', 'expense'];

biz.put('/accounts/:code', wrap(async (req, res) => {
  const code = String(req.params.code);
  if (!/^[0-9A-Za-z.-]{1,20}$/.test(code)) throw bad('bad_code');
  const name = str(req.body.name, 200);
  if (!name) throw bad('bad_name');
  const type = TYPES.includes(req.body.type) ? req.body.type : null;
  if (!type) throw bad('bad_type');
  const bank = req.body.bank && typeof req.body.bank === 'object'
    ? { bank: str(req.body.bank.bank, 100), number: str(req.body.bank.number, 40), holder: str(req.body.bank.holder, 200) } : null;
  await tx(req, async (db) => {
    const cur = (await db.query('select type, sys from acc_accounts where business_id = $1 and code = $2', [B(req), code])).rows[0];
    if (cur && cur.type !== type) {
      const used = (await db.query('select 1 from acc_lines where business_id = $1 and account = $2 limit 1', [B(req), code])).rowCount;
      if (used || cur.sys) throw bad('account_in_use', 409);
    }
    await db.query(
      `insert into acc_accounts (business_id, code, name, name_en, type, bank, active) values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (business_id, code) do update set name = $3, name_en = $4, type = $5, bank = $6, active = $7`,
      [B(req), code, name, str(req.body.name_en, 200), type, bank && type === 'asset' ? bank : null, req.body.active !== false]);
  });
  res.json({ ok: true });
}));

biz.delete('/accounts/:code', wrap(async (req, res) => {
  await tx(req, async (db) => {
    const cur = (await db.query('select sys from acc_accounts where business_id = $1 and code = $2', [B(req), req.params.code])).rows[0];
    if (!cur) throw bad('not_found', 404);
    const used = (await db.query('select 1 from acc_lines where business_id = $1 and account = $2 limit 1', [B(req), req.params.code])).rowCount;
    if (cur.sys || used) throw bad('account_in_use', 409);
    await db.query('delete from acc_accounts where business_id = $1 and code = $2', [B(req), req.params.code]);
  });
  res.json({ ok: true });
}));

/* ---------- Contacts and items ---------- */

function contactFields(c) {
  return {
    kind: ['customer', 'vendor', 'both'].includes(c.kind) ? c.kind : 'customer',
    is_company: c.is_company !== false,
    name: str(c.name, 300),
    tax_id: str(String(c.tax_id ?? '').replace(/\D/g, ''), 13),
    branch: str(c.branch, 40),
    address: str(c.address, 600),
    phone: str(c.phone, 60),
    email: str(c.email, 200),
    contact_name: str(c.contact_name, 200),
    credit_days: Number.isFinite(Number(c.credit_days)) && c.credit_days !== '' && c.credit_days != null ? Math.min(365, Math.max(0, Math.floor(Number(c.credit_days)))) : null,
    note: str(c.note, 1000),
    archived: !!c.archived,
  };
}

async function upsertRow(db, table, id, bizId, fields) {
  const keys = Object.keys(fields);
  if (id) {
    const r = await db.query(`update ${table} set ${keys.map((k, i) => `${k} = $${i + 3}`).join(', ')} where id = $1 and business_id = $2 returning *`,
      [id, bizId, ...keys.map((k) => fields[k])]);
    if (!r.rows[0]) throw bad('not_found', 404);
    return r.rows[0];
  }
  const r = await db.query(`insert into ${table} (business_id, ${keys.join(', ')}) values ($1, ${keys.map((_, i) => `$${i + 2}`).join(', ')}) returning *`,
    [bizId, ...keys.map((k) => fields[k])]);
  return r.rows[0];
}

biz.post('/contacts', wrap(async (req, res) => {
  const f = contactFields(req.body || {});
  if (!f.name) throw bad('bad_name');
  res.json({ contact: await tx(req, (db) => upsertRow(db, 'acc_contacts', null, B(req), f)) });
}));
biz.put('/contacts/:id', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  const f = contactFields(req.body || {});
  if (!f.name) throw bad('bad_name');
  res.json({ contact: await tx(req, (db) => upsertRow(db, 'acc_contacts', req.params.id, B(req), f)) });
}));

function itemFields(i) {
  return {
    kind: ['product', 'stock'].includes(i.kind) ? i.kind : 'service',
    barcode: str(i.barcode, 60),
    image: image(i.image, 200000),
    cost: num(i.cost),
    stock_open: Number.isFinite(Number(i.stock_open)) ? Math.round(Number(i.stock_open) * 10000) / 10000 : 0,
    category: str(i.category, 100),
    sku: str(i.sku, 60),
    name: str(i.name, 300),
    unit: str(i.unit, 30),
    price: num(i.price),
    account: typeof i.account === 'string' && /^[0-9A-Za-z.-]{1,20}$/.test(i.account) ? i.account : null,
    description: str(i.description, 2000),
    archived: !!i.archived,
  };
}
biz.post('/items', wrap(async (req, res) => {
  const f = itemFields(req.body || {});
  if (!f.name) throw bad('bad_name');
  res.json({ item: await tx(req, (db) => upsertRow(db, 'acc_items', null, B(req), f)) });
}));
biz.put('/items/:id', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  const f = itemFields(req.body || {});
  if (!f.name) throw bad('bad_name');
  res.json({ item: await tx(req, (db) => upsertRow(db, 'acc_items', req.params.id, B(req), f)) });
}));

// Stock on hand for items that count stock: opening + bought (expenses) − sold (invoices and cash receipts).
biz.get('/stock', wrap(async (req, res) => {
  const rows = await tx(req, async (db) => (await db.query(
    `select l->>'itemId' as id,
            sum(case when d.type = 'EX' then (l->>'qty')::numeric else 0 end) as bought,
            sum(case when d.type <> 'EX' then (l->>'qty')::numeric else 0 end) as sold
     from acc_docs d, jsonb_array_elements(d.lines) l
     where d.business_id = $1 and d.status <> 'void' and l->>'itemId' is not null
       and (d.type in ('IV', 'EX') or (d.type = 'RE' and (d.ref_id is null or not exists (select 1 from acc_docs r where r.id = d.ref_id and r.type = 'IV'))))
     group by 1`, [B(req)])).rows);
  res.json({ stock: Object.fromEntries(rows.map((r) => [r.id, { bought: Number(r.bought), sold: Number(r.sold) }])) });
}));

/* ---------- Documents ---------- */

async function nextNumber(db, bizId, prefix, date) {
  const key = counterKey(prefix, date);
  const r = await db.query(
    `insert into acc_counters (business_id, key, last) values ($1, $2, 1)
     on conflict (business_id, key) do update set last = acc_counters.last + 1 returning last`, [bizId, key]);
  return docNumber(prefix, date, r.rows[0].last);
}

async function accountsOf(db, bizId) {
  const rows = (await db.query('select code, type, sys, bank, active from acc_accounts where business_id = $1', [bizId])).rows;
  const sys = {};
  for (const a of rows) if (a.sys) sys[a.sys] = a.code;
  return { rows, byCode: new Map(rows.map((a) => [a.code, a])), sys };
}

const isMoneyAccount = (a) => a && a.type === 'asset' && (a.sys === 'cash' || a.sys === 'bank' || !!a.bank);

// Rebuilds the journal lines a document posts.
async function repost(db, bizId, doc) {
  await db.query('delete from acc_entries where doc_id = $1', [doc.id]);
  const acc = await accountsOf(db, bizId);
  const ref = doc.ref_id ? (await db.query('select * from acc_docs where id = $1', [doc.ref_id])).rows[0] : null;
  const lines = postingsFor(doc, acc.sys, ref);
  for (const stage of ['doc', 'pay']) {
    const part = lines.filter((l) => l.stage === stage);
    if (!part.length) continue;
    if (!balanced(part)) throw new Error(`unbalanced posting for ${doc.number}`);
    const date = stage === 'pay' ? (doc.pay?.date || doc.date) : (doc.type === 'RE' ? (doc.pay?.date || doc.date) : doc.date);
    const e = (await db.query(
      'insert into acc_entries (business_id, date, number, memo, doc_id) values ($1, $2, $3, $4, $5) returning id',
      [bizId, date, doc.number, doc.contact?.name || null, doc.id])).rows[0];
    for (const l of part) {
      if (!acc.byCode.has(l.account)) throw bad('unknown_account', 409);
      const party = [acc.sys.ar, acc.sys.ap].includes(l.account) ? doc.contact_id : null;
      await db.query('insert into acc_lines (entry_id, business_id, account, debit, credit, memo, contact_id) values ($1, $2, $3, $4, $5, $6, $7)',
        [e.id, bizId, l.account, l.debit, l.credit, l.memo, party]);
    }
  }
}

async function contactSnapshot(db, bizId, body) {
  if (isUuid(body.contact_id)) {
    const c = (await db.query('select * from acc_contacts where id = $1 and business_id = $2', [body.contact_id, bizId])).rows[0];
    if (!c) throw bad('bad_contact');
    return { id: c.id, snap: { name: c.name, tax_id: c.tax_id, branch: c.branch, address: c.address, phone: c.phone, email: c.email, is_company: c.is_company } };
  }
  const c = body.contact || {};
  return { id: null, snap: { name: str(c.name, 300) || '', tax_id: str(c.tax_id, 13), branch: str(c.branch, 40), address: str(c.address, 600), phone: str(c.phone, 60), email: str(c.email, 200), is_company: c.is_company !== false } };
}

// Transfer slips / proof of payment kept with the payment: files in the receipts bucket under acc/<business>/.
function cleanSlips(list, bizId) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  return list.map((x) => (typeof x === 'string' ? { key: x } : x)).filter((x) => x && typeof x.key === 'string'
    && x.key.startsWith(`acc/${bizId}/`) && x.key.length <= 200 && !seen.has(x.key) && seen.add(x.key))
    .slice(0, 10).map((x) => ({ key: x.key, name: str(x.name, 120) }));
}

function cleanPay(p, acc, date, bizId, keepSlips = []) {
  if (!p || typeof p !== 'object') return null;
  const a = acc.byCode.get(String(p.account || ''));
  if (!isMoneyAccount(a)) throw bad('bad_pay_account');
  return {
    date: isDate(p.date) ? p.date : date,
    account: a.code,
    fee: Math.max(0, num(p.fee)),
    method: ['cash', 'transfer', 'cheque', 'card', 'other'].includes(p.method) ? p.method : 'transfer',
    note: str(p.note, 300),
    // Printed on the receipt's payment lines: the bank and the cheque / transfer / card number.
    bank: str(p.bank, 120),
    ref: str(p.ref, 60),
    slips: p.slips === undefined ? cleanSlips(keepSlips, bizId) : cleanSlips(p.slips, bizId),
  };
}

// ภ.ง.ด.53 for a juristic person (13-digit tax ID starts with 0), ภ.ง.ด.3 for a person.
const whtFormFor = (c) => {
  const id = String(c?.tax_id || '').replace(/\D/g, '');
  if (id.length === 13) return id[0] === '0' ? 'pnd53' : 'pnd3';
  return c?.is_company === false ? 'pnd3' : 'pnd53';
};
// Payment voucher details on an expense (printed on ใบสำคัญจ่าย / ใบรับรองแทนใบเสร็จรับเงิน / ใบรับสินค้า).
const VOUCHER_FORMS = ['pv', 'rc', 'gr'];
function cleanVoucher(v) {
  if (!v || typeof v !== 'object') return null;
  const out = {
    form: VOUCHER_FORMS.includes(v.form) ? v.form : 'pv',
    prepared_by: str(v.prepared_by, 120),
    approved_by: str(v.approved_by, 120),
    received_by: str(v.received_by, 120),
    received_id: str(String(v.received_id || '').replace(/[^\d-]/g, ''), 20),
  };
  return Object.entries(out).some(([k, x]) => x && !(k === 'form' && x === 'pv')) ? out : null;
}
const WHT_INCOME = ['ค่าบริการ', 'ค่าจ้างทำของ', 'ค่าเช่า', 'ค่าโฆษณา', 'ค่าขนส่ง', 'ค่าวิชาชีพอิสระ', 'ค่านายหน้า', 'ดอกเบี้ย', 'เงินปันผล', 'ค่ารางวัล', 'อื่น ๆ'];

// Builds a document row from what the browser sent. `cur` is the stored document when editing.
async function buildDoc(db, req, body, cur) {
  const bizId = B(req);
  const type = cur ? cur.type : body.type;
  if (!DOC_TYPES.includes(type)) throw bad('bad_type');
  const acc = await accountsOf(db, bizId);
  const date = isDate(body.date) ? body.date : (cur?.date || bangkokToday());
  const vatReg = req.biz.vat_registered;
  let ref = null;
  const refId = cur ? cur.ref_id : (isUuid(body.ref_id) ? body.ref_id : null);
  if (refId) {
    ref = (await db.query('select * from acc_docs where id = $1 and business_id = $2', [refId, bizId])).rows[0];
    if (!ref) throw bad('bad_ref');
    if (!cur && ref.status === 'void') throw bad('ref_void', 409);
  }
  // A receipt for an invoice carries the invoice's lines and customer; only WHT rates may change.
  const fromInvoice = type === 'RE' && ref?.type === 'IV';
  if (fromInvoice && !cur) {
    const open = (await db.query("select 1 from acc_docs where ref_id = $1 and type = 'RE' and status <> 'void'", [ref.id])).rowCount;
    if (open) throw bad('already_received', 409);
  }
  const src = fromInvoice ? ref : body;
  let lines = Array.isArray(src.lines) ? src.lines.slice(0, 200) : [];
  if (fromInvoice && Array.isArray(body.lines)) lines = lines.map((l, i) => ({ ...l, wht: body.lines[i]?.wht ?? l.wht }));
  if (!lines.length) throw bad('no_lines');
  const contact = fromInvoice ? { id: ref.contact_id, snap: ref.contact } : await contactSnapshot(db, bizId, body);
  if (!contact.snap.name) throw bad('bad_contact');

  let taxInvoice = type === 'EX' ? !!body.tax_invoice : (type === 'IV' ? !!body.tax_invoice && vatReg : false);
  let vatRate = 0;
  if (fromInvoice) vatRate = Number(ref.vat_rate);
  else if (type === 'EX') vatRate = taxInvoice ? (Number(body.vat_rate) === 0 ? 0 : 7) : 0;
  else vatRate = vatReg && Number(body.vat_rate) !== 0 ? 7 : 0;
  const priceMode = (fromInvoice ? ref.price_mode : body.price_mode) === 'incl' ? 'incl' : 'excl';
  const discount = fromInvoice ? ref.discount : num(body.discount);

  // Line accounts: income accounts on sales documents, expense (or asset) accounts on expenses.
  const allowed = type === 'EX' ? ['expense', 'asset'] : ['income'];
  lines = lines.map((l) => {
    const a = acc.byCode.get(String(l?.account || ''));
    return { ...l, account: a && allowed.includes(a.type) && !isMoneyAccount(a) ? a.code : null };
  });
  const t = computeTotals(lines, { discount, priceMode, vatRate });
  if (t.total < 0) throw bad('negative_total');
  // VAT on a sale needs a tax invoice: the receipt is it unless the invoice already was.
  if (type === 'RE') taxInvoice = t.vat > 0 && (fromInvoice ? !ref.tax_invoice : true);

  let status = cur?.status;
  let pay = cur?.pay || null;
  if (type === 'QT') status = ['open', 'accepted', 'rejected'].includes(body.status) ? body.status : (cur?.status || 'open');
  if (type === 'IV') status = cur?.status || 'open';
  if (type === 'RE') { status = 'done'; pay = cleanPay(body.pay || { account: acc.sys.cash }, acc, date, bizId, cur?.pay?.slips); }
  if (type === 'EX') {
    if (body.pay !== undefined) pay = body.pay ? cleanPay(body.pay, acc, date, bizId, cur?.pay?.slips) : null;
    status = pay ? 'paid' : 'open';
  }
  let whtCert = cur?.wht_cert || null;
  if (type === 'EX' && t.wht > 0) {
    whtCert = {
      ...(whtCert || {}),
      form: body.wht_form === 'pnd3' || body.wht_form === 'pnd53' ? body.wht_form : whtFormFor(contact.snap),
      income: WHT_INCOME.includes(body.wht_income) ? body.wht_income : (whtCert?.income || 'ค่าบริการ'),
    };
  }
  const dueDate = type !== 'RE' && isDate(body.due_date) ? body.due_date : null;
  return {
    type, date, due_date: dueDate, status, contact_id: contact.id, contact: contact.snap,
    tax_invoice: taxInvoice, price_mode: priceMode, vat_rate: vatRate, lines: t.lines, discount: t.discount,
    subtotal: t.subtotal, vat_base: t.vat_base, vat: t.vat, total: t.total, wht: t.wht,
    ref_id: refId, ref_no: str(body.ref_no, 60), ref_date: isDate(body.ref_date) ? body.ref_date : null,
    pay, wht_cert: whtCert, notes: str(body.notes, 2000),
    voucher: type !== 'EX' ? null : body.voucher !== undefined ? cleanVoucher(body.voucher) : (cur?.voucher ?? null),
    ref_title: type !== 'EX' ? null : body.ref_title !== undefined ? str(body.ref_title, 120) : (cur?.ref_title ?? null),
    project: body.project !== undefined ? str(body.project, 80) : (cur?.project ?? null),
    attachment: typeof body.attachment === 'string' && body.attachment.startsWith(`acc/${bizId}/`) ? body.attachment.slice(0, 200) : (cur?.attachment || null),
  };
}

const COLS = ['type', 'date', 'due_date', 'status', 'contact_id', 'contact', 'tax_invoice', 'price_mode', 'vat_rate', 'lines', 'discount',
  'subtotal', 'vat_base', 'vat', 'total', 'wht', 'ref_id', 'ref_no', 'ref_date', 'pay', 'wht_cert', 'notes', 'attachment', 'ref_title', 'project', 'voucher'];
const jsonCols = new Set(['contact', 'lines', 'pay', 'wht_cert', 'voucher']);
const val = (k, v) => (jsonCols.has(k) && v != null ? JSON.stringify(v) : v);

// After a document changes: number the WHT certificate, update the source document's status, post.
async function afterSave(db, req, doc) {
  const bizId = B(req);
  if (doc.type === 'EX' && doc.status === 'paid' && doc.wht > 0 && !doc.wht_cert?.number) {
    const prefix = req.biz.settings?.prefixes?.WHT || DEFAULT_PREFIX.WHT;
    doc.wht_cert = { ...doc.wht_cert, number: await nextNumber(db, bizId, prefix, doc.pay.date) };
    await db.query('update acc_docs set wht_cert = $2 where id = $1', [doc.id, JSON.stringify(doc.wht_cert)]);
  }
  if (doc.ref_id) await refreshStatus(db, doc.ref_id);
  await repost(db, bizId, doc);
}

// An invoice is paid while it has a live receipt; a quotation is accepted once converted.
async function refreshStatus(db, id) {
  const d = (await db.query('select id, type, status from acc_docs where id = $1', [id])).rows[0];
  if (!d || d.status === 'void') return;
  if (d.type === 'IV') {
    const paid = (await db.query("select 1 from acc_docs where ref_id = $1 and type = 'RE' and status <> 'void'", [id])).rowCount > 0;
    await db.query('update acc_docs set status = $2 where id = $1', [id, paid ? 'paid' : 'open']);
  } else if (d.type === 'QT') {
    const used = (await db.query("select 1 from acc_docs where ref_id = $1 and status <> 'void'", [id])).rowCount > 0;
    if (used && d.status === 'open') await db.query("update acc_docs set status = 'accepted' where id = $1", [id]);
  }
}

biz.get('/docs', wrap(async (req, res) => {
  const q = req.query;
  const where = ['business_id = $1'];
  const p = [B(req)];
  if (DOC_TYPES.includes(q.type)) { p.push(q.type); where.push(`type = $${p.length}`); }
  if (req.docTypes && req.docTypes.length < DOC_TYPES.length) { p.push(req.docTypes); where.push(`type = any($${p.length})`); }
  if (isDate(q.from)) { p.push(q.from); where.push(`date >= $${p.length}`); }
  if (isDate(q.to)) { p.push(q.to); where.push(`date <= $${p.length}`); }
  if (typeof q.status === 'string' && /^[a-z]{2,10}$/.test(q.status)) { p.push(q.status); where.push(`status = $${p.length}`); }
  if (isUuid(q.contact)) { p.push(q.contact); where.push(`contact_id = $${p.length}`); }
  if (q.via === 'ai') where.push('created_via is not null');
  const rows = await tx(req, async (db) => (await db.query(
    `select id, type, number, status, date, due_date, contact_id, contact->>'name' as contact_name, tax_invoice,
            subtotal, vat, total, wht, ref_id, (pay->>'date') as paid_date, coalesce(jsonb_array_length(case when jsonb_typeof(pay->'slips') = 'array' then pay->'slips' end), 0) as slip_count, created_at,
            attachment, ref_title, project, lines->0->>'cat' as cat, lines->0->>'account' as account, jsonb_array_length(lines) as line_count, public_token is not null as shared, ext_no,
            created_via
     from acc_docs where ${where.join(' and ')} order by date desc, number desc limit 2000`, p)).rows);
  // Short-lived links to the scanned bill pictures, for the expense list thumbnails.
  if (storageEnabled) {
    await Promise.all(rows.filter((d) => d.attachment && /\.(jpe?g|png|webp)$/.test(d.attachment)).map(async (d) => {
      d.thumb = await receiptUrl(d.attachment).catch(() => null);
    }));
  }
  res.json({ docs: rows });
}));

biz.get('/docs/:id', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  const out = await tx(req, async (db) => {
    const doc = (await db.query('select * from acc_docs where id = $1 and business_id = $2', [req.params.id, B(req)])).rows[0];
    if (!doc) throw bad('not_found', 404);
    const ref = doc.ref_id ? (await db.query('select id, type, number, date, status from acc_docs where id = $1', [doc.ref_id])).rows[0] : null;
    const children = (await db.query('select id, type, number, date, status, total from acc_docs where ref_id = $1 order by created_at', [doc.id])).rows;
    const journal = (await db.query(
      `select e.date, e.number, l.account, l.debit, l.credit, a.name from acc_entries e join acc_lines l on l.entry_id = e.id
       left join acc_accounts a on a.business_id = l.business_id and a.code = l.account
       where e.doc_id = $1 order by e.date, l.debit desc, l.account`, [doc.id])).rows;
    return { doc, ref, children, journal };
  });
  out.issuer = await issuerOf(out.doc.created_by);
  await withSlipUrls(out.doc.pay);
  if (out.doc.slip_checks?.length) await withSlipUrls({ slips: out.doc.slip_checks });
  res.json(out);
}));

biz.post('/docs', wrap(async (req, res) => {
  // The MCP server (acc/mcp.js) asks for the document as it would be saved, to show the
  // person before they confirm. Only it can set these (they are not read from the body).
  if (req.mcpPreview) return res.json({ preview: await tx(req, (db) => buildDoc(db, req, req.body || {}, null)) });
  const doc = await tx(req, async (db) => {
    const d = await buildDoc(db, req, req.body || {}, null);
    const prefix = req.biz.settings?.prefixes?.[d.type] || DEFAULT_PREFIX[d.type];
    const number = await nextNumber(db, B(req), prefix, d.date);
    const row = (await db.query(
      `insert into acc_docs (business_id, number, created_by, created_via, ${COLS.join(', ')})
       values ($1, $2, app_uid(), $3, ${COLS.map((_, i) => `$${i + 4}`).join(', ')}) returning *`,
      [B(req), number, req.mcpClient || null, ...COLS.map((k) => val(k, d[k]))])).rows[0];
    await afterSave(db, req, row);
    // Saved from a draft an AI app wrote: the draft is done, and the document remembers the app.
    if (isUuid(req.body?.draft_id)) {
      const dr = (await db.query(
        "update acc_drafts set status = 'issued', doc_id = $3, updated_at = now() where id = $1 and business_id = $2 and status = 'open' returning created_via",
        [req.body.draft_id, B(req), row.id])).rows[0];
      if (dr?.created_via && !row.created_via) {
        await db.query('update acc_docs set created_via = $2 where id = $1', [row.id, dr.created_via]);
        row.created_via = dr.created_via;
      }
    }
    return row;
  });
  if (doc.type === 'RE') ccKick(B(req), doc.ref_id).catch(() => {});
  res.json({ doc });
}));

biz.put('/docs/:id', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  const doc = await tx(req, async (db) => {
    const cur = (await db.query('select * from acc_docs where id = $1 and business_id = $2 for update', [req.params.id, B(req)])).rows[0];
    if (!cur) throw bad('not_found', 404);
    if (cur.status === 'void') throw bad('doc_void', 409);
    if (cur.type === 'IV' && cur.status === 'paid') throw bad('doc_paid', 409);
    const d = await buildDoc(db, req, req.body || {}, cur);
    const row = (await db.query(
      `update acc_docs set ${COLS.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() where id = $1 returning *`,
      [cur.id, ...COLS.map((k) => val(k, d[k]))])).rows[0];
    await afterSave(db, req, row);
    return row;
  });
  res.json({ doc });
}));

// Pay an expense, or take the payment back off it.
biz.post('/docs/:id/pay', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  const doc = await tx(req, async (db) => {
    const cur = (await db.query("select * from acc_docs where id = $1 and business_id = $2 and type = 'EX' for update", [req.params.id, B(req)])).rows[0];
    if (!cur) throw bad('not_found', 404);
    if (cur.status === 'void') throw bad('doc_void', 409);
    const acc = await accountsOf(db, B(req));
    const pay = req.body?.pay ? cleanPay(req.body.pay, acc, bangkokToday(), B(req)) : null;
    const row = (await db.query('update acc_docs set pay = $2, status = $3, updated_at = now() where id = $1 returning *',
      [cur.id, pay ? JSON.stringify(pay) : null, pay ? 'paid' : 'open'])).rows[0];
    await afterSave(db, req, row);
    return row;
  });
  res.json({ doc });
}));

// Short-lived links to show each slip; a missing bucket leaves them without one.
async function withSlipUrls(pay) {
  if (!pay?.slips?.length || !storageEnabled) return pay;
  await Promise.all(pay.slips.map(async (x) => { x.url = await receiptUrl(x.key).catch(() => null); }));
  return pay;
}

// Upload one transfer slip (image or PDF). Answers the key to put in pay.slips, and a link to show it.
biz.post('/slips', rateLimit(120, 60 * 60000), wrap(async (req, res) => {
  const mediaType = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'].includes(req.body?.mediaType) ? req.body.mediaType : null;
  const data = typeof req.body?.data === 'string' ? req.body.data : '';
  if (!mediaType || !data) throw bad('bad_file');
  if (!storageEnabled) throw bad('storage_disabled', 503);
  const buf = Buffer.from(data, 'base64');
  if (buf.length > 8 * 1024 * 1024) throw bad('too_large', 413);
  const key = `acc/${B(req)}/slip-${crypto.randomUUID()}.${mediaType === 'application/pdf' ? 'pdf' : mediaType.split('/')[1]}`;
  await putReceipt(key, buf, mediaType);
  res.json({ key, name: str(req.body.name, 120), url: await receiptUrl(key) });
}));

// Replace the slips on a receipt or a paid expense without editing the document (the books do not change).
biz.post('/docs/:id/slips', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  const pay = await tx(req, async (db) => {
    const cur = (await db.query('select id, type, status, pay from acc_docs where id = $1 and business_id = $2 for update', [req.params.id, B(req)])).rows[0];
    if (!cur) throw bad('not_found', 404);
    if (cur.status === 'void') throw bad('doc_void', 409);
    if (!cur.pay) throw bad('not_paid', 409);
    const next = { ...cur.pay, slips: cleanSlips(req.body?.slips, B(req)) };
    await db.query('update acc_docs set pay = $2, updated_at = now() where id = $1', [cur.id, JSON.stringify(next)]);
    return next;
  });
  res.json({ pay: await withSlipUrls(pay) });
}));

biz.post('/docs/:id/status', wrap(async (req, res) => {
  const status = ['open', 'accepted', 'rejected'].includes(req.body?.status) ? req.body.status : null;
  if (!status || !isUuid(req.params.id)) throw bad('bad_status');
  await tx(req, async (db) => {
    const r = await db.query("update acc_docs set status = $3, updated_at = now() where id = $1 and business_id = $2 and type = 'QT' and status <> 'void'", [req.params.id, B(req), status]);
    if (!r.rowCount) throw bad('not_found', 404);
  });
  res.json({ ok: true });
}));

biz.post('/docs/:id/void', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  const voided = await tx(req, async (db) => {
    const cur = (await db.query('select * from acc_docs where id = $1 and business_id = $2 for update', [req.params.id, B(req)])).rows[0];
    if (!cur) throw bad('not_found', 404);
    if (cur.status === 'void') return;
    const live = (await db.query("select number from acc_docs where ref_id = $1 and type = 'RE' and status <> 'void'", [cur.id])).rows[0];
    if (cur.type === 'IV' && live) throw bad('has_receipt', 409);
    const row = (await db.query("update acc_docs set status = 'void', updated_at = now(), notes = coalesce(notes, '') || $2 where id = $1 returning *",
      [cur.id, str(req.body?.reason, 300) ? `\nยกเลิก: ${str(req.body.reason, 300)}` : ''])).rows[0];
    if (row.ref_id) await refreshStatus(db, row.ref_id);
    await repost(db, B(req), row);
    return row;
  });
  if (voided?.type === 'RE') ccKick(B(req), voided.ref_id).catch(() => {});
  res.json({ ok: true });
}));

biz.post('/docs/:id/share', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  const token = await tx(req, async (db) => {
    const off = req.body?.off === true;
    const r = await db.query(
      `update acc_docs set public_token = case when $3 then null else coalesce(public_token, $4) end where id = $1 and business_id = $2 returning public_token`,
      [req.params.id, B(req), off, crypto.randomBytes(24).toString('base64url')]);
    if (!r.rows[0]) throw bad('not_found', 404);
    return r.rows[0].public_token;
  });
  res.json({ token });
}));

/* ---------- Drafts (acc_drafts): documents an AI app wrote down, not issued yet ---------- */

const draftView = (r) => ({
  id: r.id, type: r.type, status: r.status, summary: r.summary, attachment: r.attachment || null,
  created_via: r.created_via, created_at: r.created_at, doc_id: r.doc_id || null,
});

biz.get('/drafts', wrap(async (req, res) => {
  const rows = await tx(req, async (db) => (await db.query(
    `select * from acc_drafts where business_id = $1 and status = 'open' and type = any($2) order by created_at desc limit 200`,
    [B(req), req.docTypes])).rows);
  res.json({ drafts: rows.map(draftView) });
}));

biz.get('/drafts/:id', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  const row = await tx(req, async (db) => (await db.query('select * from acc_drafts where id = $1 and business_id = $2', [req.params.id, B(req)])).rows[0]);
  if (!row) throw bad('not_found', 404);
  const out = { ...draftView(row), body: row.body };
  if (row.attachment && storageEnabled) out.attachment_url = await receiptUrl(row.attachment).catch(() => null);
  res.json({ draft: out });
}));

// Saves a draft: the body POST /docs would take, checked the same way (buildDoc) but given no
// number and posted nowhere. Returns the document as it would be issued.
biz.post('/drafts', wrap(async (req, res) => {
  const body = req.body?.doc && typeof req.body.doc === 'object' ? { ...req.body.doc, type: req.body.type } : null;
  if (!body) throw bad('bad_type');
  const attachment = typeof req.body.attachment === 'string' && req.body.attachment.startsWith(`acc/${B(req)}/`) ? req.body.attachment.slice(0, 200) : null;
  const out = await tx(req, async (db) => {
    const d = await buildDoc(db, req, body, null);
    const summary = {
      contact: d.contact?.name || null, date: d.date, due_date: d.due_date, ref_no: d.ref_no,
      lines: d.lines.length, first: d.lines[0]?.name || null,
      subtotal: d.subtotal, vat: d.vat, total: d.total, wht: d.wht, paid: !!d.pay,
    };
    const row = (await db.query(
      `insert into acc_drafts (business_id, type, body, summary, attachment, created_by, created_via)
       values ($1, $2, $3, $4, $5, app_uid(), $6) returning *`,
      [B(req), d.type, JSON.stringify({ ...body, attachment: undefined }), JSON.stringify(summary), attachment, req.mcpClient || null])).rows[0];
    return { draft: draftView(row), preview: d };
  });
  res.json(out);
}));

// Puts a file on a draft (a bill picture sent after the draft was made).
biz.post('/drafts/:id/attachment', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  const key = typeof req.body?.attachment === 'string' && req.body.attachment.startsWith(`acc/${B(req)}/`) ? req.body.attachment.slice(0, 200) : null;
  if (!key) throw bad('bad_file');
  const row = await tx(req, async (db) => (await db.query(
    "update acc_drafts set attachment = $3, updated_at = now() where id = $1 and business_id = $2 and status = 'open' returning *",
    [req.params.id, B(req), key])).rows[0]);
  if (!row) throw bad('not_found', 404);
  res.json({ draft: draftView(row) });
}));

biz.delete('/drafts/:id', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  const n = await tx(req, async (db) => (await db.query(
    "update acc_drafts set status = 'discarded', updated_at = now() where id = $1 and business_id = $2 and status = 'open'", [req.params.id, B(req)])).rowCount);
  if (!n) throw bad('not_found', 404);
  res.json({ ok: true });
}));

/* ---------- Scanned purchase bills ---------- */

biz.post('/scan', rateLimit(60, 60 * 60000), wrap(async (req, res) => {
  const mediaType = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'].includes(req.body.mediaType) ? req.body.mediaType : null;
  const data = typeof req.body.data === 'string' ? req.body.data : '';
  if (!mediaType || !data) throw bad('bad_file');
  const buf = Buffer.from(data, 'base64');
  if (buf.length > 8 * 1024 * 1024) throw bad('too_large', 413);
  let key = null;
  if (storageEnabled) {
    key = `acc/${B(req)}/${crypto.randomUUID()}.${mediaType === 'application/pdf' ? 'pdf' : mediaType.split('/')[1]}`;
    await putReceipt(key, buf, mediaType);
  }
  const accounts = await tx(req, async (db) => (await db.query(
    "select code, name from acc_accounts where business_id = $1 and type = 'expense' and active order by code", [B(req)])).rows);
  let result = null;
  try {
    result = await readPurchaseDoc(data, mediaType, accounts, req.biz);
  } catch (e) {
    console.error('acc scan failed', e.status || '', e.message);
  }
  // The same vendor bill recorded before (same bill number, same vendor tax ID when known).
  let duplicate = null;
  if (result?.doc_no) {
    const taxId = result.vendor?.tax_id || null;
    duplicate = await tx(req, async (db) => (await db.query(
      `select id, number, date from acc_docs
        where business_id = $1 and type = 'EX' and status <> 'void' and lower(trim(ref_no)) = lower(trim($2))
          and ($3::text is null or coalesce(contact->>'tax_id', '') in ('', $3))
        order by created_at desc limit 1`, [B(req), String(result.doc_no).slice(0, 100), taxId])).rows[0] || null);
  }
  res.json({ attachment: key, result, duplicate });
}));

// Projects used so far, for the project picker on expenses.
biz.get('/projects', wrap(async (req, res) => {
  const rows = await tx(req, async (db) => (await db.query(
    "select project, count(*)::int as n from acc_docs where business_id = $1 and project is not null group by project order by max(created_at) desc limit 100", [B(req)])).rows);
  res.json({ projects: rows.map((r) => r.project) });
}));

biz.get('/attachment', wrap(async (req, res) => {
  const key = String(req.query.key || '');
  if (!key.startsWith(`acc/${B(req)}/`)) throw bad('not_found', 404);
  res.json({ url: await receiptUrl(key) });
}));

/* ---------- Journal vouchers ---------- */

async function saveJournal(db, req, id, body) {
  const bizId = B(req);
  const acc = await accountsOf(db, bizId);
  const date = isDate(body.date) ? body.date : bangkokToday();
  const lines = (Array.isArray(body.lines) ? body.lines : []).slice(0, 200).map((l) => ({
    account: String(l?.account || ''), debit: Math.max(0, num(l?.debit)), credit: Math.max(0, num(l?.credit)),
    memo: str(l?.memo, 300), contact_id: isUuid(l?.contact_id) ? l.contact_id : null,
  })).filter((l) => l.debit || l.credit);
  if (lines.some((l) => !acc.byCode.has(l.account))) throw bad('unknown_account');
  if (lines.some((l) => l.debit && l.credit)) throw bad('debit_and_credit');
  if (!balanced(lines)) throw bad('unbalanced');
  let entryId = id;
  if (id) {
    const r = await db.query('update acc_entries set date = $3, memo = $4 where id = $1 and business_id = $2 and doc_id is null returning id', [id, bizId, date, str(body.memo, 500)]);
    if (!r.rowCount) throw bad('not_found', 404);
    await db.query('delete from acc_lines where entry_id = $1', [id]);
  } else {
    const prefix = req.biz.settings?.prefixes?.JV || DEFAULT_PREFIX.JV;
    const number = await nextNumber(db, bizId, prefix, date);
    entryId = (await db.query('insert into acc_entries (business_id, date, number, memo) values ($1, $2, $3, $4) returning id',
      [bizId, date, number, str(body.memo, 500)])).rows[0].id;
  }
  for (const l of lines) {
    await db.query('insert into acc_lines (entry_id, business_id, account, debit, credit, memo, contact_id) values ($1, $2, $3, $4, $5, $6, $7)',
      [entryId, bizId, l.account, l.debit, l.credit, l.memo, l.contact_id]);
  }
  return entryId;
}

biz.get('/journal', wrap(async (req, res) => {
  const from = isDate(req.query.from) ? req.query.from : '1900-01-01';
  const to = isDate(req.query.to) ? req.query.to : '2999-12-31';
  const manual = req.query.manual === '1';
  const rows = await tx(req, async (db) => (await db.query(
    `select e.id, e.date, e.number, e.memo, e.doc_id, d.type as doc_type,
            json_agg(json_build_object('account', l.account, 'debit', l.debit, 'credit', l.credit, 'memo', l.memo, 'contact_id', l.contact_id)
                     order by l.debit desc, l.account) as lines
     from acc_entries e join acc_lines l on l.entry_id = e.id left join acc_docs d on d.id = e.doc_id
     where e.business_id = $1 and e.date between $2 and $3 ${manual ? 'and e.doc_id is null' : ''}
     group by e.id, d.type order by e.date desc, e.created_at desc limit 3000`, [B(req), from, to])).rows);
  res.json({ entries: rows });
}));
biz.post('/journal', wrap(async (req, res) => {
  res.json({ id: await tx(req, (db) => saveJournal(db, req, null, req.body || {})) });
}));
biz.put('/journal/:id', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  res.json({ id: await tx(req, (db) => saveJournal(db, req, req.params.id, req.body || {})) });
}));
biz.delete('/journal/:id', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  await tx(req, async (db) => {
    const r = await db.query('delete from acc_entries where id = $1 and business_id = $2 and doc_id is null', [req.params.id, B(req)]);
    if (!r.rowCount) throw bad('not_found', 404);
  });
  res.json({ ok: true });
}));

/* ---------- Reports ---------- */

biz.get('/reports/:name', wrap(async (req, res) => {
  if (!REPORTS.includes(req.params.name)) throw bad('not_found', 404);
  const out = await tx(req, (db) => report(db, req.biz, req.params.name, req.query));
  res.json(out);
}));

/* ---------- VAT: จัดการเอกสารภาษีซื้อ and เตรียมแบบภาษีรายเดือน ---------- */

const isMonth = (s) => typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
const addMonths = (ym, n) => {
  const [y, m] = ym.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};
const round2 = (x) => Math.round((Number(x) || 0) * 100) / 100;

// Every expense with its VAT state, for the purchase tax documents page.
biz.get('/vat/purchases', wrap(async (req, res) => {
  const q = req.query;
  const where = ['business_id = $1', "type = 'EX'", "status <> 'void'"];
  const p = [B(req)];
  if (isDate(q.from)) { p.push(q.from); where.push(`date >= $${p.length}`); }
  if (isDate(q.to)) { p.push(q.to); where.push(`date <= $${p.length}`); }
  const rows = await tx(req, async (db) => (await db.query(
    `select id, number, status, date, ref_no, ref_date, contact->>'name' as contact_name, contact->>'tax_id' as tax_id,
            tax_invoice, vat_rate, vat_base, vat, total, vat_status, vat_month, attachment
     from acc_docs where ${where.join(' and ')} order by date desc, number desc limit 3000`, p)).rows);
  for (const d of rows) {
    d.state = purchaseVatState(d);
    d.claim_month = d.vat_month || d.date.slice(0, 7);
    d.value = round2(d.total - d.vat);
  }
  if (storageEnabled) {
    await Promise.all(rows.filter((d) => d.attachment && /\.(jpe?g|png|webp)$/.test(d.attachment)).map(async (d) => {
      d.thumb = await receiptUrl(d.attachment).catch(() => null);
    }));
  }
  res.json({ docs: rows });
}));

// Set the tax invoice status of one or more expenses:
//   got / wait: only expenses with VAT on a tax invoice; month = the claim month (รอใช้สิทธิ์),
//               from the document month up to six months after it.
//   pp36 / none: expenses without a Thai tax invoice (a foreign service, or nothing to claim).
biz.post('/vat/purchases', wrap(async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(isUuid).slice(0, 500) : [];
  const status = ['got', 'wait', 'pp36', 'none'].includes(req.body?.status) ? req.body.status : null;
  const month = req.body?.month == null || req.body.month === '' ? null : req.body.month;
  if (!ids.length || !status) throw bad('bad_request');
  if (month !== null && !isMonth(month)) throw bad('bad_month');
  const out = await tx(req, async (db) => {
    const docs = (await db.query(
      "select id, date, tax_invoice, vat from acc_docs where business_id = $1 and type = 'EX' and status <> 'void' and id = any($2) for update",
      [B(req), ids])).rows;
    let updated = 0;
    const skipped = [];
    for (const d of docs) {
      const hasVat = d.tax_invoice && Number(d.vat) > 0;
      const own = d.date.slice(0, 7);
      let vs = null;
      let vm = null;
      if (status === 'got' || status === 'wait') {
        if (!hasVat) { skipped.push(d.id); continue; }
        vs = status;
        if (month && month !== own) {
          if (month < own || month > addMonths(own, 6)) throw bad('claim_month_range');
          vm = month;
        }
      } else {
        if (hasVat) { skipped.push(d.id); continue; }
        vs = status === 'pp36' ? 'pp36' : null;
      }
      await db.query('update acc_docs set vat_status = $2, vat_month = $3, updated_at = now() where id = $1', [d.id, vs, vm]);
      updated += 1;
    }
    return { updated, skipped };
  });
  res.json({ ok: true, ...out });
}));

// The figures of a return, worked out from the documents of the month. ภ.พ.30 lines:
// 1 sales, 2 at 0% or exempt, 4 taxable, 5 output VAT, 6 purchases claimed, 7 input VAT,
// 8 payable / 9 overpaid this month, 10 overpaid carried in, 11 net payable / 12 net overpaid.
async function returnFigures(db, biz, form, month) {
  if (form === 'PP36') {
    const p = await vatPp36(db, biz, { month });
    return { base: p.totals.base, vat: p.totals.vat, count: p.totals.count };
  }
  const s = await vatSales(db, biz, { month });
  const p = await vatPurchase(db, biz, { month });
  const prev = (await db.query("select data from acc_vat_returns where business_id = $1 and form = 'PP30' and month = $2",
    [biz.id, addMonths(month, -1)])).rows[0];
  const carry = round2(prev?.data?.l12 || 0);
  const l5 = s.totals.vat;
  const l7 = p.totals.vat;
  const net = round2(l5 - l7 - carry);
  return {
    l1: s.totals.value, l2: s.totals.zero, l3: 0, l4: s.totals.base, l5, l6: p.totals.base, l7,
    l8: round2(Math.max(l5 - l7, 0)), l9: round2(Math.max(l7 - l5, 0)), l10: carry,
    l11: round2(Math.max(net, 0)), l12: round2(Math.max(-net, 0)),
    salesCount: s.totals.count, purchaseCount: p.totals.count, waiting: p.waiting,
  };
}
// ภ.พ.30 is due on the 15th of the next month (23rd online); ภ.พ.36 on the 7th (15th online).
const dueOf = (form, month) => {
  const n = addMonths(month, 1);
  return form === 'PP36' ? { paper: `${n}-07`, online: `${n}-15` } : { paper: `${n}-15`, online: `${n}-23` };
};
const returnOut = (r) => ({ ...r, due: dueOf(r.form, r.month) });

biz.get('/vat/returns', wrap(async (req, res) => {
  const rows = await tx(req, async (db) => (await db.query(
    'select * from acc_vat_returns where business_id = $1 order by month desc, form', [B(req)])).rows);
  res.json({ returns: rows.map(returnOut) });
}));

// Make a return for a month, or work its figures out again while it is still a draft.
biz.post('/vat/returns', wrap(async (req, res) => {
  const form = ['PP30', 'PP36'].includes(req.body?.form) ? req.body.form : null;
  const month = isMonth(req.body?.month) ? req.body.month : null;
  if (!form || !month) throw bad('bad_request');
  if (form === 'PP30' && !req.biz.vat_registered) throw bad('not_vat_registered');
  const row = await tx(req, async (db) => {
    const cur = (await db.query('select * from acc_vat_returns where business_id = $1 and form = $2 and month = $3 for update', [B(req), form, month])).rows[0];
    if (cur?.status === 'filed') throw bad('return_filed', 409);
    const data = JSON.stringify(await returnFigures(db, req.biz, form, month));
    if (cur) return (await db.query('update acc_vat_returns set data = $2, updated_at = now() where id = $1 returning *', [cur.id, data])).rows[0];
    return (await db.query(
      'insert into acc_vat_returns (business_id, form, month, data, created_by) values ($1, $2, $3, $4, app_uid()) returning *',
      [B(req), form, month, data])).rows[0];
  });
  res.json({ return: returnOut(row) });
}));

// Mark a return as filed (its figures freeze) or take that back.
biz.post('/vat/returns/:id/file', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  const filed = req.body?.filed !== false;
  const at = isDate(req.body?.filed_at) ? req.body.filed_at : bangkokToday();
  const row = await tx(req, async (db) => (await db.query(
    `update acc_vat_returns set status = $3, filed_at = $4, filed_ref = $5, updated_at = now()
     where id = $1 and business_id = $2 returning *`,
    [req.params.id, B(req), filed ? 'filed' : 'draft', filed ? at : null, filed ? str(req.body?.filed_ref, 100) : null])).rows[0]);
  if (!row) throw bad('not_found', 404);
  res.json({ return: returnOut(row) });
}));

biz.delete('/vat/returns/:id', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  const n = await tx(req, async (db) => (await db.query(
    "delete from acc_vat_returns where id = $1 and business_id = $2 and status = 'draft'", [req.params.id, B(req)])).rowCount);
  if (!n) throw bad('not_found', 404);
  res.json({ ok: true });
}));

/* ---------- CapCourt Admin: monthly venue bills become invoices here ---------- */

const ccRunning = new Map();

function ccPublic(row) {
  if (!row) return null;
  const s = row.settings || {};
  return {
    base_url: row.base_url, key_suffix: row.api_key.slice(-4), enabled: row.enabled,
    settings: { itemMap: s.itemMap || {}, venueMap: s.venueMap || {}, venues: s.venues || [] },
    last_sync_at: row.last_sync_at, last_error: row.last_error, last_result: s.lastResult || null,
  };
}

function ccMaps(body, cur = {}) {
  const itemMap = {};
  for (const [k] of CC_KINDS) if (isUuid(body?.itemMap?.[k])) itemMap[k] = body.itemMap[k];
  const venueMap = {};
  for (const [v, c] of Object.entries(body?.venueMap || cur.venueMap || {}).slice(0, 500)) if (isUuid(v) && isUuid(c)) venueMap[v] = c;
  return { ...cur, itemMap: body?.itemMap ? itemMap : (cur.itemMap || {}), venueMap };
}

biz.get('/integrations/capcourt', wrap(async (req, res) => {
  const out = await tx(req, async (db) => ({
    row: (await db.query("select * from acc_integrations where business_id = $1 and kind = 'capcourt'", [B(req)])).rows[0],
    history: (await db.query(
      `select d.id, d.number, d.ext_no, d.status, d.total, d.date, d.contact->>'name' as contact_name, d.ext_reported, d.created_at,
              (select r.number from acc_docs r where r.ref_id = d.id and r.type = 'RE' and r.status <> 'void' limit 1) as receipt
       from acc_docs d where d.business_id = $1 and d.ext_source = 'capcourt' order by d.date desc, d.number desc limit 100`, [B(req)])).rows,
  }));
  res.json({ integration: ccPublic(out.row), history: out.history });
}));

biz.put('/integrations/capcourt', wrap(async (req, res) => {
  const body = req.body || {};
  const cur = await tx(req, async (db) => (await db.query("select * from acc_integrations where business_id = $1 and kind = 'capcourt'", [B(req)])).rows[0]);
  const base = body.base_url !== undefined ? cleanBase(body.base_url) : (cur?.base_url || DEFAULT_BASE);
  if (!base) throw bad('bad_url');
  const key = body.api_key ? cleanKey(body.api_key) : cur?.api_key;
  if (!key) throw bad('capcourt_key');
  if (!cur || key !== cur.api_key || base !== cur.base_url) {
    // Check the key before saving it.
    try { await ccFetch(base, key, `invoices/?since=${sinceMonth(bangkokToday())}`); } catch (e) { throw bad(e.message === 'capcourt_key' ? 'capcourt_key' : 'capcourt_down', 400); }
  }
  const settings = ccMaps(body, cur?.settings || {});
  await tx(req, (db) => db.query(
    `insert into acc_integrations (business_id, kind, base_url, api_key, settings, user_id, enabled) values ($1, 'capcourt', $2, $3, $4, app_uid(), $5)
     on conflict (business_id, kind) do update set base_url = $2, api_key = $3, settings = $4, enabled = $5, last_error = null`,
    [B(req), base, key, settings, body.enabled !== false]));
  const row = await tx(req, async (db) => (await db.query("select * from acc_integrations where business_id = $1 and kind = 'capcourt'", [B(req)])).rows[0]);
  res.json({ integration: ccPublic(row) });
}));

biz.delete('/integrations/capcourt', wrap(async (req, res) => {
  await tx(req, (db) => db.query("delete from acc_integrations where business_id = $1 and kind = 'capcourt'", [B(req)]));
  res.json({ ok: true });
}));

biz.post('/integrations/capcourt/sync', rateLimit(60, 60 * 60000), wrap(async (req, res) => {
  res.json({ result: await syncCapcourt(req.user.id, B(req)) });
}));

// Pull new bills, issue them, void the ones CapCourt cancelled, report numbers and payments.
// Safe to run any time: a bill is issued once (unique ext_id) and a report only goes once per state.
export async function syncCapcourt(userId, bizId, { fetchImpl } = {}) {
  if (ccRunning.has(bizId)) return ccRunning.get(bizId);
  const run = (async () => {
    const req = { user: { id: userId }, biz: null };
    const loaded = await asUser(userId, async (db) => ({
      biz: (await db.query('select b.*, m.role from acc_businesses b join acc_members m on m.business_id = b.id and m.user_id = app_uid() where b.id = $1', [bizId])).rows[0],
      row: (await db.query("select * from acc_integrations where business_id = $1 and kind = 'capcourt'", [bizId])).rows[0],
    }));
    if (!loaded.biz || !loaded.row) throw bad('not_found', 404);
    if (loaded.biz.role === 'viewer') throw bad('forbidden', 403);
    req.biz = loaded.biz;
    const { row } = loaded;
    const cfg = row.settings || {};
    const out = { created: [], updated: [], reported: 0, voided: [], errors: [] };
    const call = (path, opts) => ccFetch(row.base_url, row.api_key, path, { ...opts, fetchImpl });
    let invoices = [];
    try {
      invoices = (await call(`invoices/?since=${sinceMonth(bangkokToday())}`)).invoices || [];
    } catch (e) {
      await pool.query("update acc_integrations set last_sync_at = now(), last_error = $2 where business_id = $1 and kind = 'capcourt'", [bizId, e.message]);
      return { ...out, errors: [e.message] };
    }
    const venueMap = { ...(cfg.venueMap || {}) };
    const venues = new Map((cfg.venues || []).map((v) => [v.id, v]));
    for (const inv of invoices) {
      if (inv.venue?.id) venues.set(inv.venue.id, { id: inv.venue.id, name: inv.venue.name, code: inv.venue.code });
      try {
        const r = await asUser(userId, async (db) => {
          const have = (await db.query("select * from acc_docs where business_id = $1 and ext_source = 'capcourt' and ext_id = $2", [bizId, inv.id])).rows[0];
          if (have) {
            if (inv.status === 'void' && have.status === 'open') return { voided: await ccVoid(db, req, have, `CapCourt ยกเลิกบิล ${inv.number}`) };
            // CapCourt repriced a bill still waiting for payment (e.g. VAT now added on top): follow it, same number.
            if (inv.status === 'issued' && have.status === 'open' && ccChanged(have, inv)) {
              const live = (await db.query("select 1 from acc_docs where ref_id = $1 and type = 'RE' and status <> 'void'", [have.id])).rowCount;
              if (live) return null;
              const items = new Map((await db.query('select id, name, account from acc_items where business_id = $1', [bizId])).rows.map((i) => [i.id, i]));
              const d = await buildDoc(db, req, toDocBody(inv, cfg, { vatRegistered: req.biz.vat_registered, contactId: have.contact_id, items }), have);
              const doc = (await db.query(
                `update acc_docs set ${COLS.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() where id = $1 returning *`,
                [have.id, ...COLS.map((k) => val(k, d[k]))])).rows[0];
              await afterSave(db, req, doc);
              return { updated: { number: doc.number, ext_no: inv.number, total: doc.total } };
            }
            return null;
          }
          // Only bills still waiting for payment; ones settled in CapCourt before connecting stay there.
          if (inv.status !== 'issued') return null;
          let contactId = venueMap[inv.venue.id];
          if (contactId && !(await db.query('select 1 from acc_contacts where id = $1 and business_id = $2', [contactId, bizId])).rowCount) contactId = null;
          if (!contactId) {
            contactId = (await upsertRow(db, 'acc_contacts', null, bizId, contactFields(venueContact(inv.venue)))).id;
            venueMap[inv.venue.id] = contactId;
          }
          const items = new Map((await db.query('select id, name, account from acc_items where business_id = $1', [bizId])).rows.map((i) => [i.id, i]));
          const d = await buildDoc(db, req, toDocBody(inv, cfg, { vatRegistered: req.biz.vat_registered, contactId, items }), null);
          const prefix = req.biz.settings?.prefixes?.IV || DEFAULT_PREFIX.IV;
          const number = await nextNumber(db, bizId, prefix, d.date);
          const doc = (await db.query(
            `insert into acc_docs (business_id, number, created_by, ext_source, ext_id, ext_no, public_token, ${COLS.join(', ')})
             values ($1, $2, app_uid(), 'capcourt', $3, $4, $5, ${COLS.map((_, i) => `$${i + 6}`).join(', ')}) returning *`,
            [bizId, number, inv.id, inv.number, crypto.randomBytes(24).toString('base64url'), ...COLS.map((k) => val(k, d[k]))])).rows[0];
          await afterSave(db, req, doc);
          if (Math.abs(Number(doc.total) - Number(inv.total)) > 0.005) console.warn(`capcourt ${inv.number}: total ${doc.total} ≠ ${inv.total}`);
          return { created: { number: doc.number, ext_no: inv.number, total: doc.total } };
        });
        if (r?.created) out.created.push(r.created);
        if (r?.updated) out.updated.push(r.updated);
        if (r?.voided) out.voided.push(r.voided);
      } catch (e) {
        if (e.code !== '23505') out.errors.push(`${inv.number}: ${e.message}`);
      }
    }
    // Report what CapCourt does not know yet: new invoice numbers and links, and payments.
    const docs = await asUser(userId, async (db) => (await db.query(
      `select d.*, (select row_to_json(r) from (select number, date, pay from acc_docs r where r.ref_id = d.id and r.type = 'RE' and r.status <> 'void' limit 1) r) as receipt
       from acc_docs d where d.business_id = $1 and d.ext_source = 'capcourt' and d.status <> 'void'`, [bizId])).rows);
    for (const doc of docs) {
      const rep = reportFor(doc, doc.receipt);
      if (!rep) continue;
      try {
        const back = await call(`invoices/${encodeURIComponent(doc.ext_id)}/centel/`, { method: 'POST', body: rep.body });
        await asUser(userId, async (db) => {
          await db.query('update acc_docs set ext_reported = $2 where id = $1', [doc.id, rep.state]);
          if (back?.status === 'void' && doc.status === 'open') out.voided.push(await ccVoid(db, req, doc, `CapCourt ยกเลิกบิล ${doc.ext_no}`));
        });
        out.reported += 1;
      } catch (e) {
        out.errors.push(`${doc.number}: ${e.message}`);
      }
    }
    const settings = { ...cfg, venueMap, venues: [...venues.values()].slice(0, 500), lastResult: { created: out.created.length, updated: out.updated.length, reported: out.reported, voided: out.voided.length, errors: out.errors.length } };
    await pool.query("update acc_integrations set last_sync_at = now(), last_error = $2, settings = $3 where business_id = $1 and kind = 'capcourt'",
      [bizId, out.errors[0] || null, settings]);
    return out;
  })();
  ccRunning.set(bizId, run);
  try { return await run; } finally { ccRunning.delete(bizId); }
}

async function ccVoid(db, req, doc, reason) {
  const live = (await db.query("select 1 from acc_docs where ref_id = $1 and type = 'RE' and status <> 'void'", [doc.id])).rowCount;
  if (live) return null;
  const row = (await db.query("update acc_docs set status = 'void', updated_at = now(), notes = coalesce(notes, '') || $2 where id = $1 returning *", [doc.id, `\nยกเลิก: ${reason}`])).rows[0];
  await repost(db, B(req), row);
  return row.number;
}

// After a receipt for a CapCourt invoice is issued or cancelled, tell CapCourt soon (not inside the request).
async function ccKick(bizId, refId) {
  if (!refId) return;
  const r = (await pool.query(
    "select i.user_id from acc_docs d join acc_integrations i on i.business_id = d.business_id and i.kind = 'capcourt' and i.enabled where d.id = $1 and d.ext_source = 'capcourt'", [refId])).rows[0];
  if (r) setTimeout(() => syncCapcourt(r.user_id, bizId).catch((e) => console.error('capcourt sync', e.message)), 500);
}

// Hourly: CapCourt issues bills on the 1st after 06:00 (Bangkok); payments are reported on the next run too.
export function startAccJobs() {
  const tick = async () => {
    try {
      const rows = (await pool.query("select business_id, user_id from acc_integrations where kind = 'capcourt' and enabled")).rows;
      for (const r of rows) await syncCapcourt(r.user_id, r.business_id).catch((e) => console.error('capcourt sync', r.business_id, e.message));
      if (new Date(Date.now() + 7 * 3600e3).getUTCHours() >= 6) await billingTick();
    } catch (e) {
      console.error('acc jobs', e.message);
    }
  };
  setTimeout(tick, 30000);
  setInterval(tick, 60 * 60000);
  startReminderJob();
}

/* ---------- บิลรายเดือนถึงระบบของลูกค้า (billing.js, migrations/049_acc_billing_links.sql) ---------- */

function blPublic(r) {
  return {
    id: r.id, contact_id: r.contact_id, contact_name: r.contact_name || null, key_suffix: r.key_suffix, plan: r.plan, enabled: r.enabled,
    last_period: r.last_period, last_used_at: r.last_used_at, last_error: r.last_error, created_at: r.created_at,
    feed_url: `${ACC_BASE()}/api/acc/feed/v1/`,
  };
}
const blRows = (db, bizId) => db.query(
  `select l.*, c.name as contact_name from acc_billing_links l left join acc_contacts c on c.id = l.contact_id
   where l.business_id = $1 order by l.created_at`, [bizId]);

biz.get('/integrations/billing', wrap(async (req, res) => {
  const out = await tx(req, async (db) => ({
    links: (await blRows(db, B(req))).rows,
    history: (await db.query(
      `select d.id, d.number, d.status, d.total, d.date, d.due_date, d.ext_id, d.contact->>'name' as contact_name,
              (select r.number from acc_docs r where r.ref_id = d.id and r.type = 'RE' and r.status <> 'void' limit 1) as receipt
       from acc_docs d where d.business_id = $1 and d.ext_source = 'billing' order by d.date desc, d.number desc limit 100`, [B(req)])).rows,
  }));
  res.json({ links: out.links.map(blPublic), history: out.history });
}));

// A new link: the plan and a key, shown this once.
biz.post('/integrations/billing', wrap(async (req, res) => {
  const plan = BL.cleanPlan(req.body, bangkokToday());
  if (!plan) throw bad('bad_plan');
  if (!isUuid(req.body?.contact_id)) throw bad('bad_contact');
  const key = BL.newKey();
  const row = await tx(req, async (db) => {
    if (!(await db.query('select 1 from acc_contacts where id = $1 and business_id = $2', [req.body.contact_id, B(req)])).rowCount) throw bad('bad_contact');
    if (plan.item_id && !(await db.query('select 1 from acc_items where id = $1 and business_id = $2', [plan.item_id, B(req)])).rowCount) plan.item_id = null;
    const id = (await db.query(
      `insert into acc_billing_links (business_id, contact_id, key_hash, key_suffix, plan, enabled, user_id)
       values ($1, $2, $3, $4, $5, $6, app_uid()) returning id`,
      [B(req), req.body.contact_id, BL.hashKey(key), key.slice(-4), plan, req.body.enabled !== false])).rows[0].id;
    return (await blRows(db, B(req))).rows.find((r) => r.id === id);
  });
  res.json({ link: blPublic(row), key });
}));

biz.put('/integrations/billing/:id', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  const row = await tx(req, async (db) => {
    const cur = (await db.query('select * from acc_billing_links where id = $1 and business_id = $2', [req.params.id, B(req)])).rows[0];
    if (!cur) throw bad('not_found', 404);
    const plan = req.body?.plan ? BL.cleanPlan({ ...cur.plan, ...req.body.plan }, bangkokToday()) : cur.plan;
    if (!plan) throw bad('bad_plan');
    // The person who last changed it is the one the monthly job issues as.
    await db.query('update acc_billing_links set plan = $2, enabled = $3, user_id = app_uid(), last_error = null where id = $1',
      [cur.id, plan, req.body?.enabled !== undefined ? !!req.body.enabled : cur.enabled]);
    return (await blRows(db, B(req))).rows.find((r) => r.id === cur.id);
  });
  res.json({ link: blPublic(row) });
}));

// A new key; the old one stops working at once.
biz.post('/integrations/billing/:id/key', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  const key = BL.newKey();
  const n = await tx(req, async (db) => (await db.query('update acc_billing_links set key_hash = $3, key_suffix = $4 where id = $1 and business_id = $2',
    [req.params.id, B(req), BL.hashKey(key), key.slice(-4)])).rowCount);
  if (!n) throw bad('not_found', 404);
  res.json({ key });
}));

biz.delete('/integrations/billing/:id', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  await tx(req, (db) => db.query('delete from acc_billing_links where id = $1 and business_id = $2', [req.params.id, B(req)]));
  res.json({ ok: true });
}));

// Issue the month that is due now (the hourly job does the same), even if monthly issuing is off.
biz.post('/integrations/billing/:id/issue', rateLimit(60, 60 * 60000), wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  res.json({ result: await issueBilling(req.user.id, B(req), req.params.id, { force: true }) });
}));

// Issues the invoice for the month due today, once. Returns { issued, period, total } or { skipped }.
export async function issueBilling(userId, bizId, linkId, { today = bangkokToday(), force = false } = {}) {
  return asUser(userId, async (db) => {
    const bz = (await db.query('select b.*, m.role from acc_businesses b join acc_members m on m.business_id = b.id and m.user_id = app_uid() where b.id = $1', [bizId])).rows[0];
    const link = (await db.query('select * from acc_billing_links where id = $1 and business_id = $2 for update', [linkId, bizId])).rows[0];
    if (!bz || !link) throw bad('not_found', 404);
    if (bz.role === 'viewer') throw bad('forbidden', 403);
    if (!link.enabled && !force) return { skipped: 'off' };
    const period = BL.duePeriod(link.plan, today, link.last_period);
    if (!period) return { skipped: 'nothing_due' };
    const req = { user: { id: userId }, biz: bz };
    const item = link.plan.item_id ? (await db.query('select id, name, account from acc_items where id = $1 and business_id = $2', [link.plan.item_id, bizId])).rows[0] : null;
    const d = await buildDoc(db, req, BL.invoiceBody(link.plan, period, { contactId: link.contact_id, vatRegistered: bz.vat_registered, today, item }), null);
    const prefix = bz.settings?.prefixes?.IV || DEFAULT_PREFIX.IV;
    const number = await nextNumber(db, bizId, prefix, d.date);
    const doc = (await db.query(
      `insert into acc_docs (business_id, number, created_by, ext_source, ext_id, public_token, ${COLS.join(', ')})
       values ($1, $2, app_uid(), 'billing', $3, $4, ${COLS.map((_, i) => `$${i + 5}`).join(', ')})
       on conflict do nothing returning *`,
      [bizId, number, `${link.id}:${period}`, crypto.randomBytes(24).toString('base64url'), ...COLS.map((k) => val(k, d[k]))])).rows[0];
    await db.query('update acc_billing_links set last_period = $2, last_error = null where id = $1', [link.id, period]);
    if (!doc) return { skipped: 'already_issued', period };
    await afterSave(db, req, doc);
    return { issued: doc.number, period, total: doc.total };
  });
}

async function billingTick() {
  const rows = (await pool.query('select id, business_id, user_id from acc_billing_links where enabled')).rows;
  for (const r of rows) {
    try {
      await issueBilling(r.user_id, r.business_id, r.id);
    } catch (e) {
      console.error('billing link', r.id, e.message);
      await pool.query('update acc_billing_links set last_error = $2 where id = $1', [r.id, String(e.message).slice(0, 300)]).catch(() => {});
    }
  }
}

/* ---------- คลังเอกสาร: folders and link cards (migrations/046_acc_library.sql) ---------- */
// A card is only a name and a link to where the file lives (Google Drive and so on).

const LIB_COLORS = ['orange', 'blue', 'green', 'purple', 'pink', 'gray'];
const libUrl = (v) => {
  let s = String(v ?? '').trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.hostname.includes('.') && s.length <= 2000 ? u.href : null;
  } catch { return null; }
};
const libRow = (r) => ({ id: r.id, parent: r.parent_id, kind: r.kind, name: r.name, url: r.url, note: r.note, color: r.color, createdAt: r.created_at, updatedAt: r.updated_at });

// The folder something goes into: null (top level) or a folder of this business that is not
// the item itself or inside it, so a folder can't be moved into its own subfolder.
async function libParent(db, bizId, parent, self) {
  if (parent == null || parent === '') return null;
  if (!isUuid(parent)) throw bad('bad_folder');
  const f = (await db.query(`select id from acc_library where id = $1 and business_id = $2 and kind = 'folder'`, [parent, bizId])).rows[0];
  if (!f) throw bad('bad_folder');
  if (self) {
    const loop = (await db.query(
      `with recursive up(id, parent_id) as (select id, parent_id from acc_library where id = $1
         union all select l.id, l.parent_id from acc_library l join up on l.id = up.parent_id)
       select 1 from up where id = $2 limit 1`, [parent, self])).rows[0];
    if (loop) throw bad('bad_folder');
  }
  return parent;
}

biz.get('/library', wrap(async (req, res) => {
  const rows = await tx(req, async (db) => (await db.query(
    'select * from acc_library where business_id = $1 order by kind, lower(name), created_at limit 5000', [B(req)])).rows);
  res.json({ items: rows.map(libRow) });
}));

biz.post('/library', rateLimit(600, 60 * 60000), wrap(async (req, res) => {
  const b = req.body || {};
  const kind = b.kind === 'folder' ? 'folder' : 'link';
  const url = kind === 'link' ? libUrl(b.url) : null;
  if (kind === 'link' && !url) throw bad('bad_url');
  const name = str(b.name, 200) || (url ? new URL(url).hostname.replace(/^www\./, '') : null);
  if (!name) throw bad('bad_name');
  const row = await tx(req, async (db) => {
    const n = (await db.query('select count(*)::int as n from acc_library where business_id = $1', [B(req)])).rows[0].n;
    if (n >= 5000) throw bad('too_many');
    const parent = await libParent(db, B(req), b.parent);
    return (await db.query(
      `insert into acc_library (business_id, parent_id, kind, name, url, note, color, created_by) values ($1, $2, $3, $4, $5, $6, $7, $8) returning *`,
      [B(req), parent, kind, name, url, str(b.note, 1000), LIB_COLORS.includes(b.color) ? b.color : null, req.user.id])).rows[0];
  });
  res.json({ item: libRow(row) });
}));

biz.put('/library/:id', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  const b = req.body || {};
  const row = await tx(req, async (db) => {
    const cur = (await db.query('select * from acc_library where id = $1 and business_id = $2', [req.params.id, B(req)])).rows[0];
    if (!cur) throw bad('not_found', 404);
    const next = { ...cur };
    if (b.name !== undefined) { next.name = str(b.name, 200); if (!next.name) throw bad('bad_name'); }
    if (b.url !== undefined && cur.kind === 'link') { next.url = libUrl(b.url); if (!next.url) throw bad('bad_url'); }
    if (b.note !== undefined) next.note = str(b.note, 1000);
    if (b.color !== undefined) next.color = LIB_COLORS.includes(b.color) ? b.color : null;
    if (b.parent !== undefined) next.parent_id = await libParent(db, B(req), b.parent, cur.id);
    return (await db.query(
      `update acc_library set name = $2, url = $3, note = $4, color = $5, parent_id = $6, updated_at = now() where id = $1 returning *`,
      [cur.id, next.name, next.url, next.note, next.color, next.parent_id])).rows[0];
  });
  res.json({ item: libRow(row) });
}));

biz.delete('/library/:id', wrap(async (req, res) => {
  if (!isUuid(req.params.id)) throw bad('not_found', 404);
  const n = await tx(req, async (db) => (await db.query('delete from acc_library where id = $1 and business_id = $2', [req.params.id, B(req)])).rowCount);
  if (!n) throw bad('not_found', 404);
  res.json({ ok: true });
}));

/* ---------- Public shapes ---------- */

function publicDoc(d, ref) {
  return {
    type: d.type, number: d.number, status: d.status, date: d.date, due_date: d.due_date, contact: d.contact,
    tax_invoice: d.tax_invoice, price_mode: d.price_mode, vat_rate: d.vat_rate,
    lines: (d.lines || []).map(({ account, itemId, ...l }) => l),
    discount: d.discount, subtotal: d.subtotal, vat_base: d.vat_base, vat: d.vat, total: d.total, wht: d.wht,
    pay: d.pay ? { date: d.pay.date, method: d.pay.method, bank: d.pay.bank || null, ref: d.pay.ref || null } : null, notes: d.notes,
    ref: ref ? { type: ref.type, number: ref.number, date: ref.date } : null,
    // Paying an open invoice with a transfer slip (POST /public/:token/slip), and how the last one went.
    slip: d.type === 'IV' ? {
      open: d.status === 'open' && storageEnabled,
      auto: !!SC.slipKey(),
      due: SC.due(d),
      last: (() => { const c = (d.slip_checks || []).at(-1); return c ? { at: c.at, status: c.status, message: c.message, receipt: c.receipt || null } : null; })(),
    } : null,
  };
}

const ACCT_TYPES = ['savings', 'current', 'fixed'];
function cleanChannel(b) {
  if (!b || typeof b !== 'object') return null;
  const kind = b.kind === 'other' ? 'other' : 'bank';
  const c = {
    id: /^[a-z0-9]{6,16}$/.test(b.id || '') ? b.id : Math.random().toString(36).slice(2, 10),
    kind, active: b.active !== false,
    bank: str(b.bank, 100), number: str(b.number, 40), name: str(b.name, 200), branch: str(b.branch, 100),
  };
  if (kind === 'bank') {
    c.acctType = ACCT_TYPES.includes(b.acctType) ? b.acctType : 'savings';
    return c.bank && c.number ? c : null;
  }
  // Other channels: bank = what it is (e.g. ช่องทางรับชำระออนไลน์), name = provider (e.g. Stripe), number = optional detail.
  return c.bank || c.name ? c : null;
}

function publicBusiness(b) {
  return {
    name: b.name, name_en: b.name_en, tax_id: b.tax_id, branch: b.branch, address: b.address, phone: b.phone,
    email: b.email, website: b.website, logo: b.logo, vat_registered: b.vat_registered,
    // The signature and stamp only leave the app when the business chose to sign documents automatically.
    signature: b.settings?.signAuto ? b.signature : null, stamp: b.settings?.signAuto ? b.stamp : null,
    settings: {
      payment: b.settings?.payment || null, banks: (b.settings?.banks || []).filter((x) => x.active !== false), promptpay: b.settings?.promptpay || null, notes: b.settings?.notes || {}, signer: b.settings?.signer || null, signerTitle: b.settings?.signerTitle || null, signAuto: !!b.settings?.signAuto, lang: b.settings?.lang || 'th', color: b.settings?.color || null },
  };
}

export default router;
