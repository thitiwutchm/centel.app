// บิลรายเดือนถึงระบบของลูกค้า (2026-11-28). A business bills a customer a fixed monthly fee
// (e.g. K&B → ทิพย์สิริ ลอจ์ด, 1,490 บาท) and the customer's own system shows those bills to
// its owner, the way Welcome Dink shows its CapCourt bills:
//
//   - The business sets up a link for one customer (contact): the monthly service and price.
//     Every hour the api issues that month's invoice (IV) once, on the 1st of the month.
//   - The link has a key (cab_…), shown once. The customer's system calls
//     GET /api/acc/feed/v1/invoices with it and sees every invoice issued to that customer,
//     with a link to the public document page (PromptPay QR, PDF) and, once a receipt is
//     issued, the receipt / tax invoice.
//
// This file is the pure part (keys, periods, the invoice body, what the feed shows) so tests
// can run without a database; the database work lives in routes.js next to the document code.
import crypto from 'node:crypto';

const PUBLIC_BASE = process.env.ACC_PUBLIC_URL || 'https://account.centel.app';
export const docLink = (token) => (token ? `${PUBLIC_BASE}/doc.html?t=${token}` : '');

export const newKey = () => `cab_${crypto.randomBytes(24).toString('base64url')}`;
export const hashKey = (k) => crypto.createHash('sha256').update(String(k)).digest('hex');
export const cleanKey = (v) => (typeof v === 'string' && /^cab_[A-Za-z0-9_-]{32}$/.test(v) ? v : null);

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
export const monthOf = (day) => day.slice(0, 7);
export function addMonths(ym, n) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}
export const lastDay = (ym) => {
  const [y, m] = ym.split('-').map(Number);
  return `${ym}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
};
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

// What the business sets for a link. Returns null when something needed is missing.
// timing 'after' = the bill on the 1st covers the month just ended (like CapCourt's bills);
// 'before' = it covers the month that starts that day.
export function cleanPlan(b, today) {
  if (!b || typeof b !== 'object') return null;
  const name = String(b.name ?? '').trim().slice(0, 200);
  const price = Math.round(Number(b.price) * 100) / 100;
  if (!name || !(price > 0) || price > 10_000_000) return null;
  return {
    name,
    price,
    price_mode: b.price_mode === 'excl' ? 'excl' : 'incl',
    due_days: Math.min(60, Math.max(0, Math.floor(Number(b.due_days ?? 7)) || 0)),
    timing: b.timing === 'before' ? 'before' : 'after',
    start: MONTH.test(b.start || '') ? b.start : monthOf(today),
    item_id: typeof b.item_id === 'string' && /^[0-9a-f-]{36}$/i.test(b.item_id) ? b.item_id : null,
  };
}

// The month a bill is due for on `today` (Bangkok), or null when there is nothing to issue:
// before the plan starts, or that month was already issued.
export function duePeriod(plan, today, lastIssued) {
  const period = plan.timing === 'before' ? monthOf(today) : addMonths(monthOf(today), -1);
  if (period < plan.start) return null;
  if (lastIssued && period <= lastIssued) return null;
  return period;
}

const thMonth = (ym) => `${ym.slice(5, 7)}/${ym.slice(0, 4)}`;

// The invoice body (what POST /docs takes) for one month of a plan.
export function invoiceBody(plan, period, { contactId, vatRegistered, today, item = null }) {
  return {
    type: 'IV',
    date: today,
    due_date: addDays(today, plan.due_days),
    contact_id: contactId,
    tax_invoice: false,
    price_mode: plan.price_mode,
    vat_rate: vatRegistered ? 7 : 0,
    lines: [{
      itemId: item ? item.id : null,
      name: `${plan.name} ${thMonth(period)}`,
      desc: '',
      qty: 1,
      unit: 'เดือน',
      price: plan.price,
      vat: true,
      account: item?.account || null,
    }],
    notes: `รอบบิล ${period}-01 ถึง ${lastDay(period)}`,
  };
}

const money = (n) => Number(n || 0).toFixed(2);

// One invoice as the customer's system sees it. Amounts are strings with two decimals.
// receipt: { number, date, pay, public_token } of the live receipt, or null.
export function feedInvoice(d, { seller, receipt = null, detail = false }) {
  const period = d.ext_source === 'billing' && /:(\d{4}-\d{2})$/.test(d.ext_id || '') ? d.ext_id.slice(-7) : null;
  const status = d.status === 'void' ? 'void' : d.status === 'paid' || receipt ? 'paid' : 'issued';
  const out = {
    id: d.id,
    number: d.number,
    status,
    period: period ? { start: `${period}-01`, end: lastDay(period) } : null,
    issued_on: d.date,
    due_on: d.due_date || null,
    paid_at: receipt ? `${receipt.pay?.date || receipt.date}T12:00:00+07:00` : null,
    currency: 'THB',
    subtotal: money(Number(d.total) - Number(d.vat)),
    vat: money(d.vat),
    vat_rate: money(d.vat_rate),
    total: money(d.total),
    prices_include_vat: d.price_mode === 'incl',
    seller,
    venue: { name: d.contact?.name || '' },
    centel: {
      url: docLink(d.public_token),
      number: d.number,
      receipt: receipt?.number || '',
      receipt_url: receipt ? docLink(receipt.public_token) : '',
    },
  };
  if (detail) {
    out.lines = (d.lines || []).map((l) => ({ description: [l.name, l.desc].filter(Boolean).join(' · '), quantity: money(l.qty), amount: money(l.amount) }));
    out.note = d.notes || '';
  }
  return out;
}
