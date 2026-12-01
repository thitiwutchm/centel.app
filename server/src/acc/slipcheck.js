// Customers pay an invoice by sending a transfer slip (from the public document link, or from a
// connected system such as a CapCourt venue's back office). Slip2Go reads the slip and confirms
// the transfer with the bank; this file then judges it against the invoice: the amount due, the
// business's own receiving accounts and the date. Pure functions + the HTTP client, so tests run
// without a database. The database work (receipt, duplicate check) lives in routes.js.
// Nothing here is logged: no key, slip image, names or account numbers.

// SLIP2GO_URL is for tests only (a stand-in Slip2Go on localhost).
export const SLIP2GO_URL = process.env.SLIP2GO_URL || 'https://connect.slip2go.com/api/verify-slip/qr-base64/info';
const FOUND = new Set(['200000', '200200']);

// Slip2Go answers HTTP 200 with its own code when the bank says no (https://slip2go.com/guide/response).
const ERRORS = {
  200404: 'ไม่พบสลิปนี้ในระบบธนาคาร', 200500: 'สลิปเสียหรือสลิปปลอม', 200502: 'ธนาคารขัดข้อง ลองส่งใหม่ในอีกไม่กี่นาที',
  400002: 'อ่านรูปสลิปไม่ได้', 400005: 'อ่านรูปสลิปไม่ได้', 429000: 'ตรวจสลิปถี่เกินไป ลองใหม่อีกสักครู่',
  500500: 'ระบบธนาคารหรือระบบตรวจสลิปขัดข้อง', 500503: 'ระบบตรวจสลิปกำลังปิดปรับปรุง',
};

export const slipKey = () => process.env.SLIP2GO_SECRET_KEY || '';

// { ok: true, slip } or { ok: false, code, message }. slip: { transRef, amount, date, receiver: { name, account, proxy, bank } }
export async function readSlip({ apiKey, image, fetchImpl = fetch }) {
  let res;
  try {
    res = await fetchImpl(SLIP2GO_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: { imageBase64: image } }),
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    return { ok: false, code: 'unreachable', message: 'ติดต่อระบบตรวจสลิปไม่ได้' };
  }
  let body = {};
  try { body = await res.json(); } catch { /* empty */ }
  const code = String(body.code ?? `HTTP_${res.status}`);
  if (!res.ok || !FOUND.has(code) || !body.data) {
    return { ok: false, code, message: ERRORS[code] || (code.startsWith('401') ? 'ระบบตรวจสลิปใช้งานไม่ได้ชั่วคราว' : 'ตรวจสลิปไม่สำเร็จ') };
  }
  const d = body.data;
  const acc = d.receiver?.account || {};
  return {
    ok: true,
    slip: {
      transRef: typeof d.transRef === 'string' ? d.transRef.trim() : '',
      amount: Number(d.amount),
      date: d.dateTime || null,
      receiver: {
        name: acc.name || '',
        account: acc.bank?.account || '',
        proxy: acc.proxy?.account || '',
        bank: d.receiver?.bank?.name || '',
      },
    },
  };
}

const TITLES = /^(นางสาว|นาง|นาย|น\.ส\.|ด\.ช\.|ด\.ญ\.|บริษัท|บมจ\.?|บจก\.?|หจก\.?|ห้างหุ้นส่วนจำกัด|mr\.?|mrs\.?|ms\.?|miss|company)\s*/i;
const SUFFIX = /\s*(จำกัด\s*\(มหาชน\)|จำกัด|\(มหาชน\)|co\.?,?\s*ltd\.?|company limited|limited|ltd\.?|plc\.?|inc\.?)\s*$/i;
const tokens = (v) => String(v || '').trim().toLowerCase().replace(TITLES, '').replace(SUFFIX, '').replace(/[.(),&]/g, ' ').split(/\s+/).filter(Boolean);

// Masked slip values keep some real digits ("xxx-xxx-6699", "xxx-x-x5366-x"): every visible digit
// must match the account, or the visible tail (4+ digits) must end it.
export function maskedMatches(masked, full) {
  const m = String(masked || '').replace(/[^0-9x]/gi, '').toLowerCase();
  const f = String(full || '').replace(/\D/g, '');
  if (!m || !f || !/\d/.test(m)) return false;
  if (m.length === f.length) return [...m].every((ch, i) => ch === 'x' || ch === f[i]);
  const tail = m.replace(/^x+/, '').replace(/x+$/, '');
  return /^\d{4,}$/.test(tail) && f.includes(tail);
}

// Slips show the name in full and may shorten the last word or drop the end ("นาย ฐิติวุฒิ จ",
// "บจก. เค แอนด์ บี เทค อินโนเวชั่น กรุ๊ป"): every word must match ours in order, the last one may be its start.
// A one-word name only counts when ours is that one word too.
export function nameMatches(slipName, ours) {
  const a = tokens(slipName);
  const b = tokens(ours);
  if (!a.length || !b.length || a.length > b.length || (a.length === 1 && b.length > 1)) return false;
  return a.every((w, i) => (i === a.length - 1 ? b[i].startsWith(w) : b[i] === w));
}

// Where the business takes money: bank account numbers, PromptPay IDs and names, from the
// business settings (ช่องทางการเงิน, PromptPay) and the money accounts in the chart of accounts.
export function receiversOf(biz, accounts = []) {
  const s = biz?.settings || {};
  const numbers = [];
  const names = [biz?.name, biz?.name_en];
  for (const b of s.banks || []) {
    if (!b || b.active === false) continue;
    if (b.number) numbers.push(b.number);
    names.push(b.name);
  }
  for (const a of accounts) {
    if (a?.bank?.number) numbers.push(a.bank.number);
    if (a?.bank?.holder) names.push(a.bank.holder);
  }
  const promptpay = s.promptpay?.id ? [s.promptpay.id] : [];
  if (s.promptpay?.name) names.push(s.promptpay.name);
  return {
    numbers: [...new Set(numbers.map((n) => String(n).replace(/\D/g, '')).filter((n) => n.length >= 6))],
    promptpay,
    names: [...new Set(names.filter((n) => typeof n === 'string' && n.trim()))],
  };
}

const bkkDay = (ms) => new Date(ms + 7 * 3600e3).toISOString().slice(0, 10);
export const due = (doc) => Math.round((Number(doc.total) - Number(doc.wht || 0)) * 100) / 100;
const baht = (n) => `฿${Number(n).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// The verdict for one slip against one invoice: status 'approved' or 'mismatch' with a reason.
export function judge(slip, doc, rcv, { nowMs = Date.now() } = {}) {
  const r = slip.receiver || {};
  const summary = {
    transRef: slip.transRef || null,
    amount: Number.isFinite(slip.amount) ? slip.amount : null,
    date: slip.date || null,
    receiver: r.name || '',
    bank: r.bank || '',
  };
  const no = (reason, message) => ({ ...summary, status: 'mismatch', reason, message });
  if (!slip.transRef) return no('unreadable', 'อ่านเลขอ้างอิงในสลิปไม่ได้');
  const want = due(doc);
  if (!Number.isFinite(slip.amount) || Math.abs(slip.amount - want) > 0.005) {
    return no('amount_mismatch', `ยอดในสลิป ${Number.isFinite(slip.amount) ? baht(slip.amount) : '?'} ไม่ตรงกับยอดที่ต้องชำระ ${baht(want)}`);
  }
  // The money reached us when the slip shows one of our account numbers, one of our PromptPay IDs,
  // or our name (the bank's own record of the account holder). A PromptPay ID pays into whichever
  // bank account it is linked to, which need not be one listed in the settings, so a name match is
  // enough on its own.
  const named = rcv.names.some((n) => nameMatches(r.name, n));
  const ours = named
    || (!!r.account && rcv.numbers.some((n) => maskedMatches(r.account, n)))
    || (!!r.proxy && [...rcv.promptpay, ...rcv.numbers].some((n) => maskedMatches(r.proxy, n)));
  if (!ours) return no('receiver_mismatch', `ผู้รับในสลิป (${r.name || r.account || r.proxy || 'ไม่ทราบ'}) ไม่ใช่บัญชีรับเงินของกิจการ`);
  const paid = Date.parse(slip.date);
  if (!Number.isFinite(paid) || paid > nowMs + 5 * 60000) return no('bad_date', 'วันเวลาในสลิปไม่ถูกต้อง');
  if (bkkDay(paid) < String(doc.date).slice(0, 10)) return no('before_doc', 'สลิปนี้โอนก่อนวันที่ออกใบแจ้งหนี้');
  return { ...summary, status: 'approved', message: 'ตรวจกับธนาคารแล้ว ยอดและผู้รับตรง' };
}

// The money account to receive into: the one whose bank account the slip shows, else the main bank, else cash.
export function payAccountFor(slip, accounts, sys) {
  const masked = slip.receiver?.account;
  const hit = masked && accounts.find((a) => a.active !== false && a.bank?.number && maskedMatches(masked, a.bank.number));
  return hit?.code || sys.bank || sys.cash;
}

export const slipDay = (slip) => bkkDay(Date.parse(slip.date));
