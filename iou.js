'use strict';

/* ติดเงิน (IOU): money someone lent me or paid for me first, or that I lent or paid for
   someone. It is only a note of who owes whom and for what: it never moves a wallet and is
   never counted in a total, a budget or a report. It is the 4th choice in the add sheet
   (รายจ่าย · รายรับ · โอนเงิน · ติดเงิน).

   money.ious = [{ id, dir, kind, person, amount, date, due?, note?, repaid: [{ id, date, amount, txnId? }] }]
     dir:  'owed' = เขาติดฉัน (they owe me) · 'owe' = ฉันติดเขา (I owe them)
     kind: 'loan' = ยืมเงิน · 'advance' = สำรองจ่าย (paid for the other first)
   When money comes back the person can also record it in a wallet (an income or an expense,
   through the usual add sheet); that entry's id is kept on the repayment as txnId.
   Signed in, rows sync through /api/ious (server/migrations/043_ious.sql).

   Card + share link (migration 052): when I paid for someone with a credit card, the row keeps
   card = { name, cutDay, dueDay?, billId? } (picked from my credit card bills or typed), so we
   know which statement it lands on and when they should pay me back. Each person who owes me
   can get a link, centel.app/iou/<slug>-<token> (iou.html, server/src/iouShare.js), that shows
   only what they owe me and when to pay; I can share, change or turn it off here. */

function iouLeft(o) {
  const paid = (o.repaid || []).reduce((s, x) => s + (Number(x.amount) || 0), 0);
  return Math.max(0, Math.round((o.amount - paid) * 100) / 100);
}
const iouOpen = (o) => iouLeft(o) > 0;

/* Card dates (same rule as server/src/iouShare.js cardDates): spent on day D with a card cut
   on day C lands on this month's statement when D ≤ C, else next month's; the card bill is due
   on the first due day after that cut. Short months clamp to their last day. */
function iouCardDates(date, card) {
  if (!card || !card.cutDay || !/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return null;
  const dimOf = (y, m) => new Date(y, m, 0).getDate();
  const at = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(Math.min(d, dimOf(y, m))).padStart(2, '0')}`;
  const nxt = (y, m) => (m === 12 ? [y + 1, 1] : [y, m + 1]);
  let [y, m, d] = date.split('-').map(Number);
  const c = card.cutDay;
  if (d > Math.min(c, dimOf(y, m))) [y, m] = nxt(y, m);
  const out = { cut: at(y, m, c) };
  if (card.dueDay) { const [dy, dm] = card.dueDay > c ? [y, m] : nxt(y, m); out.cardDue = at(dy, dm, card.dueDay); }
  return out;
}
// When they should pay me back: the date I set, else the card bill's due date, else the cut.
function iouPayBy(o) {
  if (o.due) return o.due;
  const cd = o.dir === 'owed' && iouCardDates(o.date, o.card);
  return cd ? (cd.cardDue || cd.cut) : '';
}
// My credit cards: credit card bills (with their cut and due days), then cards typed on earlier rows.
function iouCards() {
  const out = [];
  const seen = new Set();
  (typeof state !== 'undefined' ? state.bills : []).filter((b) => b.category === 'credit').forEach((b) => {
    out.push({ billId: b.id, name: b.name, cutDay: b.cutDay || undefined, dueDay: b.type !== 'once' ? b.dueDay || undefined : undefined });
    seen.add(b.name.trim().toLowerCase());
  });
  [...(money.ious || [])].sort((a, b) => b.date.localeCompare(a.date)).forEach((o) => {
    const c = o.card;
    if (!c || c.billId || seen.has(c.name.trim().toLowerCase())) return;
    seen.add(c.name.trim().toLowerCase());
    out.push({ name: c.name, cutDay: c.cutDay, dueDay: c.dueDay });
  });
  return out.slice(0, 8);
}
const iouSameCard = (a, b) => !!a && !!b && (a.billId && b.billId ? a.billId === b.billId : !a.billId && !b.billId && a.name.trim().toLowerCase() === b.name.trim().toLowerCase());
// "💳 KTC · ตัดรอบ 25 ธ.ค. 69" for a row's sub line.
function iouCardLine(o) {
  if (o.dir !== 'owed' || !o.card) return '';
  const cd = iouCardDates(o.date, o.card);
  return `💳 ${esc(o.card.name)}${cd ? ` ตัดรอบ ${thDate(cd.cut)}` : ''}`;
}
// One line saying what happened, e.g. "บอล ยืมเงินฉัน", "ฉันสำรองจ่ายให้ บอล".
function iouLine(o) {
  const p = o.person || 'ใครสักคน';
  if (o.dir === 'owed') return o.kind === 'advance' ? `ฉันสำรองจ่ายให้ ${p}` : `${p} ยืมเงินฉัน`;
  return o.kind === 'advance' ? `${p} สำรองจ่ายให้ฉัน` : `ฉันยืมเงิน ${p}`;
}
function iouTotals() {
  const t = { owed: 0, owe: 0, n: 0 };
  (money.ious || []).forEach((o) => { const l = iouLeft(o); if (l > 0) { t[o.dir] += l; t.n++; } });
  t.owed = Math.round(t.owed * 100) / 100;
  t.owe = Math.round(t.owe * 100) / 100;
  return t;
}
// Names used before, most recent first, for the quick-pick chips.
function iouPeople() {
  const seen = new Map();
  [...(money.ious || [])].sort((a, b) => b.date.localeCompare(a.date)).forEach((o) => {
    const k = o.person.trim().toLowerCase();
    if (k && !seen.has(k)) seen.set(k, o.person.trim());
  });
  if (typeof cloud !== 'undefined' && cloud.partner && !seen.has(partnerName().toLowerCase())) seen.set(partnerName().toLowerCase(), partnerName());
  return [...seen.values()].slice(0, 8);
}

function saveIou(o) {
  money.ious = money.ious || [];
  upsert(money.ious, o);
  if (isCloud()) cloudCall('PUT', `/ious/${o.id}`, o); else saveMoney();
}
function deleteIou(o) {
  money.ious = (money.ious || []).filter((x) => x.id !== o.id);
  if (isCloud()) cloudCall('DELETE', `/ious/${o.id}`); else saveMoney();
}

const IOU_ICON = '<path d="M7 10.5 4 13.5l3 3M4 13.5h9M17 13.5l3-3-3-3M20 10.5h-9"/>';
const IOU_EMOJI = { owed: '🫴', owe: '🙏' };

function iouRow(o, sel) {
  const left = iouLeft(o);
  const done = left <= 0;
  const part = !done && left < o.amount;
  const nf = iouFilesOf(o.id).length;
  const pick = sel && !done;
  return `
    <button class="item iou-item${done ? ' done' : ''}${pick ? ' pickable' : ''}${pick && sel.has(o.id) ? ' picked' : ''}" data-iou="${o.id}">
      ${pick ? `<span class="iou-tick" aria-hidden="true">${sel.has(o.id) ? '✓' : ''}</span>` : ''}
      <div class="ico round iou-ico ${o.dir}">${IOU_EMOJI[o.dir]}</div>
      <div class="main"><div class="name"><span translate="no">${esc(o.note || (o.kind === 'advance' ? 'สำรองจ่าย' : 'ยืมเงิน'))}</span></div>
        <div class="sub">${typeof splitTag === 'function' && splitTag(o) ? `<span class="split-tag" translate="no">${splitTag(o)}</span> ` : ''}${esc(iouLine(o))} · ${thDate(o.date)}${!done && iouPayBy(o) ? ` · คืนภายใน ${thDate(iouPayBy(o))}` : ''}${nf ? ` · 📎 ${nf}` : ''}</div>
        ${!done && iouCardLine(o) ? `<div class="sub iou-card-sub">${iouCardLine(o)}</div>` : ''}</div>
      <div class="right"><div class="amt iou-amt ${o.dir}">${done ? 'คืนครบแล้ว' : masked(baht(left))}</div>
        ${part ? `<div class="sub">เต็ม ${baht(o.amount)}</div>` : done ? `<div class="sub">${baht(o.amount)}</div>` : ''}
        ${o.fx ? `<div class="amt-fx">${curAmt(o.fx.amt, o.fx.cur)}</div>` : ''}</div>
    </button>`;
}

// The two totals side by side: what others owe me, and what I owe.
function iouTiles(t = iouTotals()) {
  return `<div class="iou-tiles">
      <button type="button" class="iou-tile owed" data-action="ious" data-dir="owed"><span>${IOU_EMOJI.owed} เขาติดฉัน</span><b>${masked(baht(t.owed))}</b></button>
      <button type="button" class="iou-tile owe" data-action="ious" data-dir="owe"><span>${IOU_EMOJI.owe} ฉันติดเขา</span><b>${masked(baht(t.owe))}</b></button>
    </div>`;
}

// Home: shown while anything is still owed either way.
function iouCard() {
  const t = iouTotals();
  if (!t.n) return '';
  const open = (money.ious || []).filter(iouOpen).sort((a, b) => (a.due || a.date).localeCompare(b.due || b.date)).slice(0, 3);
  return `
    <div class="section-row"><span>ติดเงิน</span><button class="link-btn" data-action="ious">ดูทั้งหมด</button></div>
    <div class="card list-card iou-card">
      ${iouTiles(t)}
      ${open.map((o) => iouRow(o)).join('')}
    </div>`;
}

/* ---------- List ---------- */

function iouListSheet(dir = '') {
  let filter = dir;
  let showDone = false;
  // Ticking: one person at a time, only what they still owe me.
  let pickFor = '';
  const sel = new Set();
  const paint = () => {
    const all = money.ious || [];
    const list = all.filter((o) => !filter || o.dir === filter);
    const open = list.filter(iouOpen);
    const done = list.filter((o) => !iouOpen(o)).sort((a, b) => b.date.localeCompare(a.date));
    // Outstanding items grouped by person, the person owing the most first.
    const groups = new Map();
    open.forEach((o) => {
      const k = o.person.trim().toLowerCase();
      if (!groups.has(k)) groups.set(k, { name: o.person.trim(), items: [], net: 0 });
      const g = groups.get(k);
      g.items.push(o);
      g.net += (o.dir === 'owed' ? 1 : -1) * iouLeft(o);
    });
    const gl = [...groups.values()].sort((a, b) => Math.abs(b.net) - Math.abs(a.net));
    gl.forEach((g) => g.items.sort((a, b) => a.date.localeCompare(b.date)));
    $('#iouBody').innerHTML = `
      ${iouTiles()}
      ${isCloud() ? `<button type="button" class="split-entry" id="iouSplits"><span class="split-entry-ico">🧳</span><span><b>Split บิล</b><small>${splits && splits.length ? `${splits.filter((p) => p.status !== 'done').length} โปรเจกต์ที่กำลังเก็บ` : 'หารค่าใช้จ่ายทริป ได้ลิงก์เก็บเงินรายคน'}</small></span>${svgIcon('chev', 'svg-i sm')}</button>` : ''}
      <div class="chips filters iou-filters">
        <button type="button" class="chip ${!filter ? 'on' : ''}" data-iou-f="">ทั้งหมด</button>
        <button type="button" class="chip ${filter === 'owed' ? 'on' : ''}" data-iou-f="owed">เขาติดฉัน</button>
        <button type="button" class="chip ${filter === 'owe' ? 'on' : ''}" data-iou-f="owe">ฉันติดเขา</button>
      </div>
      ${gl.length ? gl.map((g) => `
        <div class="section-row iou-person"><span translate="no">${esc(g.name)}</span>
          ${g.items.some((o) => o.dir === 'owed') ? `<button type="button" class="iou-share-btn${iouShareFor(g.name) ? ' on' : ''}" data-share="${esc(g.name)}">${IOU_LINK_SVG}${iouShareFor(g.name) ? 'ลิงก์' : 'ส่งลิงก์'}</button>` : ''}
          ${isCloud() && g.items.filter((o) => o.dir === 'owed').length > 1 ? `<button type="button" class="iou-share-btn iou-pick-btn${pickFor === iouKey(g.name) ? ' on' : ''}" data-pick="${esc(g.name)}">${pickFor === iouKey(g.name) ? 'ยกเลิก' : '☑︎ ติ๊กจ่าย'}</button>` : ''}
          <b class="iou-net ${g.net >= 0 ? 'owed' : 'owe'}">${g.net >= 0 ? 'ติดฉัน' : 'ฉันติด'} ${masked(baht(Math.abs(Math.round(g.net * 100) / 100)))}</b></div>
        ${pickFor === iouKey(g.name) ? `<button type="button" class="link-btn iou-pick-all" data-pickall="${esc(g.name)}">${g.items.filter((o) => o.dir === 'owed').every((o) => sel.has(o.id)) ? 'ไม่เลือกทั้งหมด' : 'เลือกทั้งหมด'}</button>` : ''}
        <div class="card list-card">${g.items.map((o) => iouRow(o, pickFor === iouKey(g.name) && o.dir === 'owed' ? sel : null)).join('')}</div>`).join('') : `
        <div class="card empty-card">
          <div class="e-ico">🤝</div>
          <b>${all.length ? 'ไม่มีเงินค้างอยู่' : 'ยังไม่มีรายการติดเงิน'}</b>
          <div class="muted small">จดไว้ว่าใครยืมเงิน หรือใครสำรองจ่ายอะไรให้ใคร ไม่หักจากกระเป๋าเงินและไม่นับในรายงาน</div>
        </div>`}
      ${done.length ? `
        <button type="button" class="section-row iou-done-toggle" id="iouDoneT"><span>คืนครบแล้ว (${done.length})</span>${svgIcon('chev', `svg-i sm${showDone ? ' down' : ''}`)}</button>
        ${showDone ? `<div class="card list-card">${done.map((o) => iouRow(o)).join('')}</div>` : ''}` : ''}
      ${pickFor ? `<div class="save-bar iou-paybar"><button type="button" class="save-pill" id="iouPaySel" ${sel.size ? '' : 'disabled'}>${sel.size
        ? `จ่ายแล้ว ${sel.size} รายการ · ${baht(Math.round([...sel].reduce((t, id) => t + iouLeft((money.ious || []).find((o) => o.id === id) || { amount: 0 }), 0) * 100) / 100)}`
        : 'เลือกรายการที่จ่ายแล้ว'}</button></div>` : ''}`;
  };
  openSheet(`
    <div class="sheet-head">
      <button class="close-x" data-action="close" aria-label="ปิด"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg></button>
      <h2>ติดเงิน</h2>
      <button class="link-btn strong" id="iouAdd">＋ เพิ่ม</button>
    </div>
    <div id="iouBody"></div>
  `);
  paint();
  // Which people already have a link (shown on their share button).
  if (isCloud()) Promise.all([iouLoadShares(), iouLoadFiles(), splitLoad()]).then(() => { if ($('#iouBody')) paint(); });
  $('#iouBody').addEventListener('click', (e) => {
    if (e.target.closest('#iouSplits')) { splitListSheet({ back: () => iouListSheet(filter) }); return; }
    const pk = e.target.closest('[data-pick]');
    if (pk) { const k = iouKey(pk.dataset.pick); pickFor = pickFor === k ? '' : k; sel.clear(); paint(); return; }
    const pa = e.target.closest('[data-pickall]');
    if (pa) {
      const mine = (money.ious || []).filter((o) => o.dir === 'owed' && iouOpen(o) && iouKey(o.person) === pickFor);
      if (mine.every((o) => sel.has(o.id))) sel.clear(); else mine.forEach((o) => sel.add(o.id));
      paint(); return;
    }
    if (e.target.closest('#iouPaySel')) {
      if (!sel.size) return;
      iouPaySheet([...sel], { back: () => iouListSheet(filter), done: () => iouListSheet(filter) });
      return;
    }
    const pr = e.target.closest('.iou-item.pickable');
    if (pr) { const id = pr.dataset.iou; if (sel.has(id)) sel.delete(id); else sel.add(id); paint(); return; }
    const f = e.target.closest('[data-iou-f]');
    if (f) { filter = f.dataset.iouF; paint(); return; }
    const tile = e.target.closest('.iou-tile');
    if (tile) { e.stopPropagation(); filter = filter === tile.dataset.dir ? '' : tile.dataset.dir; paint(); return; }
    if (e.target.closest('#iouDoneT')) { showDone = !showDone; paint(); return; }
    const sh = e.target.closest('[data-share]');
    if (sh) { iouShareSheet(sh.dataset.share, { back: () => iouListSheet(filter) }); return; }
    const row = e.target.closest('[data-iou]');
    if (row) { const o = (money.ious || []).find((x) => x.id === row.dataset.iou); if (o) iouForm(o, {}, { back: () => iouListSheet(filter) }); }
  });
  $('#iouAdd').addEventListener('click', () => iouForm(null, filter ? { dir: filter } : {}, { back: () => iouListSheet(filter) }));
}

/* ---------- Add / edit ----------
   New entries open from the add sheet's 4th choice, so the same type switch sits on top;
   tapping รายจ่าย / รายรับ / โอนเงิน goes back to the usual form with what was typed. */

function iouForm(o, preset = {}, opts = {}) {
  const isNew = !o;
  const d = o ? { ...o, repaid: [...(o.repaid || [])] } : {
    id: newId(), dir: 'owed', kind: 'advance', person: '', amount: '', date: dateStr(new Date()), note: '', repaid: [], ...preset,
  };
  // Another currency (a yuan slip switched here, or an entry saved that way): the amount is typed
  // in that currency and saved in baht at the day's rate plus the fee, like a transaction.
  // fx keeps what the slip said, so the list and the share link can show it.
  let cur = (o ? o.fx && o.fx.cur : preset.currency) || 'THB';
  const typed = o && o.fx ? o.fx.amt : d.amount;
  const people = iouPeople();
  const back = () => (opts.back ? opts.back() : closeSheet());
  openSheet(`
    <div class="sheet-head">
      <button class="close-x" data-action="close" aria-label="ยกเลิก"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg></button>
      <h2>${isNew ? 'เพิ่มรายการ' : 'ติดเงิน'}</h2>
      <span class="sheet-head-pad"></span>
    </div>
    ${isNew && !opts.back ? `<div class="seg" id="txType">
      <button type="button" data-ttype="expense">รายจ่าย</button>
      <button type="button" data-ttype="income">รายรับ</button>
      <button type="button" data-ttype="transfer">โอนเงิน</button>
      <button type="button" data-ttype="iou" class="on">ติดเงิน</button>
    </div>` : ''}
    <div class="seg iou-dir" id="iDir">
      <button type="button" data-dir="owed">${IOU_EMOJI.owed} เขาติดฉัน</button>
      <button type="button" data-dir="owe">${IOU_EMOJI.owe} ฉันติดเขา</button>
    </div>
    <div class="form tx-rows">
      <div class="tr tr-amt" id="iAmtWrap">
        <div class="tr-ico"><button type="button" class="cur-chip" id="iCur" aria-label="สกุลเงิน">${esc(cur)}</button></div>
        <div class="tr-body"><label class="tr-lab" for="iAmount">จำนวนเงิน</label><input id="iAmount" inputmode="decimal" placeholder="0" value="${typed}"><div class="fx-line" id="iFx" hidden></div></div>
      </div>
      <div class="tr"><div class="tr-ico">${svgIcon('user')}</div>
        <div class="tr-body col"><input id="iPerson" aria-label="ใคร" placeholder="ใคร เช่น ชื่อเพื่อน" value="${esc(d.person)}" autocomplete="off" translate="no">
          ${people.length ? `<div class="chips iou-people" id="iPeople">${people.map((p) => `<button type="button" class="chip" data-person="${esc(p)}" translate="no">${esc(p)}</button>`).join('')}</div>` : ''}</div></div>
      <div class="tr"><div class="tr-ico">${svgIcon('swap')}</div>
        <div class="tr-body col"><span class="tr-lab">แบบไหน</span>
          <div class="seg" id="iKind"><button type="button" data-kind="advance">สำรองจ่าย</button><button type="button" data-kind="loan">ยืมเงิน</button></div></div></div>
      <div class="tr"><div class="tr-ico">${svgIcon('note')}</div>
        <div class="tr-body"><input id="iNote" aria-label="ค่าอะไร" placeholder="ค่าอะไร เช่น ค่าข้าว ค่าตั๋ว" value="${esc(d.note || '')}" autocomplete="off"></div></div>
      <div class="tr tr-date"><div class="tr-ico">${svgIcon('cal')}</div>
        <div class="tr-body">
          <button type="button" class="day-step" data-step="-1" aria-label="วันก่อนหน้า">${svgIcon('chev', 'svg-i sm flip')}</button>
          <label class="date-pill"><span id="iDateTxt"></span><input type="date" id="iDate" value="${d.date}" aria-label="วันที่"></label>
          <button type="button" class="day-step" data-step="1" aria-label="วันถัดไป">${svgIcon('chev', 'svg-i sm')}</button>
        </div></div>
      <div class="tr"><div class="tr-ico">${svgIcon('clock')}</div>
        <div class="tr-body"><label for="iDue">กำหนดคืน</label><span style="flex:1"></span>
          <label class="date-pill iou-due"><span id="iDueTxt"></span><input type="date" id="iDue" value="${d.due || ''}" aria-label="กำหนดคืน"></label>
          <button type="button" class="iou-due-x" id="iDueX" aria-label="ไม่กำหนด" ${d.due ? '' : 'hidden'}>✕</button></div></div>
      <div class="tr iou-card-row" id="iCardRow"><div class="tr-ico">${svgIcon('card')}</div>
        <div class="tr-body col"><span class="tr-lab">จ่ายด้วยบัตรเครดิต</span>
          <div class="chips iou-cards" id="iCards"></div>
          <div class="iou-card-days" id="iCardDays" hidden>
            <input id="iCardName" aria-label="ชื่อบัตร" placeholder="ชื่อบัตร เช่น KTC, บัตร KBank" autocomplete="off" translate="no">
            <label>ตัดรอบ<select id="iCut"></select></label>
            <label>ครบกำหนด<select id="iCardDue"></select></label>
          </div></div></div>
    </div>
    <div class="iou-say" id="iSay"></div>
    ${d.splitItemId && typeof splitOfItem === 'function' && splitOfItem(d.splitItemId) ? `<button type="button" class="split-from" id="iSplit">${splitTag(d)} · มาจาก ${esc(splitOfItem(d.splitItemId).name)}<small>แก้ยอดหรือการหารที่หน้าโปรเจกต์ ›</small></button>` : ''}
    <p class="hint">จดไว้ดูเท่านั้น ไม่หักจากกระเป๋าเงินและไม่นับในยอดรวม งบประมาณ หรือรายงาน</p>
    ${isNew ? '' : `
      <div class="section-row"><span>ประวัติการคืน</span><span class="iou-left" id="iLeft"></span></div>
      <div class="card list-card" id="iRepaid"></div>
      <button class="btn" id="iRepay">${d.dir === 'owed' ? 'ได้รับเงินคืน' : 'คืนเงินแล้ว'}</button>
      ${isCloud() ? `<div class="section-row"><span>ใบเสร็จ / สลิป</span><label class="link-btn strong iou-attach">＋ แนบไฟล์<input type="file" id="iFile" accept="application/pdf,image/jpeg,image/png,image/heic,image/webp" multiple hidden></label></div>
      <div class="card list-card" id="iFiles"></div>
      ${d.dir === 'owed' ? '<p class="hint">ไฟล์ที่แนบ (PDF, JPEG, PNG) จะขึ้นในลิงก์ที่ส่งให้คนที่ติดเงิน ให้เขาเปิดหรือดาวน์โหลดได้ทีละรายการ</p>' : ''}` : ''}
      ${d.dir === 'owed' ? `<button class="btn ghost" id="iShare">🔗 ส่งลิงก์ให้ <span translate="no">${esc(d.person)}</span> ดูยอดค้าง</button>` : ''}
      <button class="btn danger" id="iDel">ลบรายการ</button>`}
    <div class="save-bar"><button type="button" class="save-pill" id="iSave">${isNew ? 'บันทึกติดเงิน' : 'บันทึก'}</button></div>
  `);

  // The rate for cur on the entry's day: { rate, rateDate, src }, null while it loads or failed.
  // An edited entry keeps its own rate and fee while its currency and day stay the same.
  const keepFx = () => o && o.fx && o.fx.cur === cur && o.date === $('#iDate').value;
  let fxR = o && o.fx ? { rate: o.fx.rate, rateDate: o.fx.date, src: o.fx.src } : null;
  const fee = () => (o && o.fx && o.fx.cur === cur ? o.fx.fee || 0 : fxFee());
  const raw = () => num($('#iAmount').value) || 0;
  const inBaht = () => (cur === 'THB' ? raw() : fxR ? fxThb(raw(), fxR.rate, fee()) : 0);
  const read = () => ({ ...d, person: $('#iPerson').value.trim(), amount: inBaht(), fx: cur !== 'THB' && fxR && raw() > 0 ? fxOf(cur, raw(), fxR, fee()) : undefined, note: $('#iNote').value.trim(), date: $('#iDate').value, due: $('#iDue').value || undefined, card: d.dir === 'owed' ? d.card : undefined });
  // Card chips: none, each of my cards, or another card typed here. A picked card's cut and
  // due days can be changed for this row only (the bill itself is not touched).
  const cards = iouCards();
  if (d.card && !cards.some((c) => iouSameCard(c, d.card))) cards.unshift({ ...d.card });
  let customCard = false;
  const dayOpts = (cur, none) => `<option value="">${none}</option>` + Array.from({ length: 31 }, (_, i) => i + 1)
    .map((n) => `<option value="${n}" ${Number(cur) === n ? 'selected' : ''}>วันที่ ${n}</option>`).join('');
  const paintCards = () => {
    const c = d.card;
    $('#iCards').innerHTML = `<button type="button" class="chip ${!c && !customCard ? 'on' : ''}" data-card="-1">ไม่ใช่บัตร</button>`
      + cards.map((k, i) => `<button type="button" class="chip ${c && !customCard && iouSameCard(k, c) ? 'on' : ''}" data-card="${i}" translate="no">${esc(k.name)}</button>`).join('')
      + `<button type="button" class="chip ${customCard ? 'on' : ''}" data-card="new">＋ บัตรอื่น</button>`;
    $('#iCardDays').hidden = !c && !customCard;
    $('#iCardName').hidden = !customCard;
    if (document.activeElement !== $('#iCut')) $('#iCut').innerHTML = dayOpts(c && c.cutDay, 'ไม่ทราบ');
    if (document.activeElement !== $('#iCardDue')) $('#iCardDue').innerHTML = dayOpts(c && c.dueDay, 'ไม่ทราบ');
  };
  const paint = () => {
    document.querySelectorAll('#iDir button').forEach((x) => x.classList.toggle('on', x.dataset.dir === d.dir));
    document.querySelectorAll('#iKind button').forEach((x) => x.classList.toggle('on', x.dataset.kind === d.kind));
    $('#iAmtWrap').className = `tr tr-amt ${d.dir === 'owed' ? 'iou-owed' : 'exp'}`;
    const x = read();
    const cd = x.dir === 'owed' && iouCardDates(x.date, x.card);
    const payBy = iouPayBy(x);
    const sayAmt = cur === 'THB' ? (x.amount ? baht(x.amount) : '') : raw() ? `${curAmt(raw(), cur)}${x.amount ? ` (≈ ${baht(x.amount)})` : ''}` : '';
    $('#iSay').innerHTML = `<span class="iou-ico ${d.dir}">${IOU_EMOJI[d.dir]}</span><span>${esc(iouLine(x))}${sayAmt ? ` <b>${sayAmt}</b>` : ''}${x.note ? ` · ${esc(x.note)}` : ''}${
      cd ? `<br><small>💳 ${esc(x.card.name)} ตัดรอบ ${thDate(cd.cut)}${cd.cardDue ? ` · บัตรครบกำหนด ${thDate(cd.cardDue)}` : ''}</small>` : ''}${
      payBy && x.dir === 'owed' ? `<br><small>คืนภายใน <b>${thDate(payBy)}</b></small>` : ''}</span>`;
    $('#iCardRow').hidden = d.dir !== 'owed';
    paintCards();
    const pv = $('#iDate').value;
    $('#iDateTxt').textContent = pv ? `${TH_DOW_FULL[parseDs(pv).getDay()]} ${thDate(pv)}` : 'เลือกวันที่';
    const dv = $('#iDue').value;
    $('#iDueTxt').textContent = dv ? thDate(dv) : 'ไม่กำหนด';
    $('#iDueX').hidden = !dv;
    document.querySelectorAll('#iPeople [data-person]').forEach((b) => b.classList.toggle('on', b.dataset.person.toLowerCase() === x.person.toLowerCase()));
    if ($('#iRepaid')) {
      const left = iouLeft(x);
      $('#iLeft').textContent = left > 0 ? `ค้างอีก ${baht(left)}` : 'คืนครบแล้ว';
      $('#iLeft').className = `iou-left ${left > 0 ? d.dir : 'done'}`;
      $('#iRepaid').innerHTML = d.repaid.length ? d.repaid.map((r) => `
        <div class="item iou-pay">
          <div class="ico round iou-ico done">✓</div>
          <div class="main"><div class="name">${baht(r.amount)}</div><div class="sub">${thDate(r.date)}${r.txnId ? ` · ${money.txns.some((t) => t.id === r.txnId) ? 'ลงในกระเป๋าเงินแล้ว' : 'รายการในกระเป๋าเงินถูกลบแล้ว'}` : ''}</div></div>
          <button type="button" class="round-btn bare iou-pay-x" data-unpay="${r.id}" aria-label="ลบการคืนนี้">${svgIcon('trash', 'svg-i sm')}</button>
        </div>`).join('') : '<div class="muted pad">ยังไม่ได้คืน</div>';
      $('#iRepay').hidden = left <= 0;
      $('#iRepay').textContent = d.dir === 'owed' ? 'ได้รับเงินคืน' : 'คืนเงินแล้ว';
    }
  };
  let fxSeq = 0;
  const paintFx = async () => {
    const el = $('#iFx');
    if (!el) return;
    if (cur === 'THB') { el.hidden = true; fxR = null; paint(); return; }
    el.hidden = false;
    const seq = ++fxSeq;
    if (!keepFx()) {
      fxR = null;
      el.textContent = 'กำลังดึงอัตราแลกเปลี่ยน…';
      try { fxR = await fxRate(cur, fxDay($('#iDate').value)); } catch (e) { /* shown below */ }
      if (seq !== fxSeq || !$('#iFx')) return;
    }
    el.innerHTML = fxR ? fxLine(cur, raw(), fxR, fee()) : 'ดึงอัตราแลกเปลี่ยนไม่ได้ ลองใหม่อีกครั้ง';
    paint();
  };
  paint();
  paintFx();

  $('#iCur').addEventListener('click', () => currencyPicker(cur, (code) => { cur = code; $('#iCur').textContent = code; paintFx(); }));
  $('#iAmount').addEventListener('input', () => { if (cur !== 'THB' && fxR) $('#iFx').innerHTML = fxLine(cur, raw(), fxR, fee()); });
  $('#iDate').addEventListener('change', paintFx);
  $('#iDir').addEventListener('click', (e) => { const b = e.target.closest('[data-dir]'); if (b) { d.dir = b.dataset.dir; paint(); } });
  $('#iKind').addEventListener('click', (e) => { const b = e.target.closest('[data-kind]'); if (b) { d.kind = b.dataset.kind; paint(); } });
  $('#iCards').addEventListener('click', (e) => {
    const b = e.target.closest('[data-card]');
    if (!b) return;
    const v = b.dataset.card;
    customCard = v === 'new';
    if (v === '-1') d.card = null;
    else if (v === 'new') { d.card = { name: '', cutDay: undefined, dueDay: undefined }; $('#iCardName').value = ''; setTimeout(() => $('#iCardName').focus(), 50); }
    else d.card = { ...cards[Number(v)] };
    paint();
  });
  $('#iCardName').addEventListener('input', () => { if (d.card) d.card.name = $('#iCardName').value.trim(); paint(); });
  $('#iCut').addEventListener('change', () => { if (d.card) d.card.cutDay = Number($('#iCut').value) || undefined; paint(); });
  $('#iCardDue').addEventListener('change', () => { if (d.card) d.card.dueDay = Number($('#iCardDue').value) || undefined; paint(); });
  ['#iAmount', '#iPerson', '#iNote'].forEach((s) => $(s).addEventListener('input', paint));
  ['#iDate', '#iDue'].forEach((s) => $(s).addEventListener('change', paint));
  $('#iDueX').addEventListener('click', () => { $('#iDue').value = ''; paint(); });
  document.querySelectorAll('.day-step').forEach((b) => b.addEventListener('click', () => {
    const x = parseDs($('#iDate').value || dateStr(new Date()));
    x.setDate(x.getDate() + Number(b.dataset.step));
    $('#iDate').value = dateStr(x);
    paint();
    paintFx();
  }));
  if ($('#iPeople')) $('#iPeople').addEventListener('click', (e) => { const b = e.target.closest('[data-person]'); if (b) { $('#iPerson').value = b.dataset.person; paint(); } });
  if ($('#txType')) $('#txType').addEventListener('click', (e) => {
    const b = e.target.closest('[data-ttype]');
    if (!b || b.dataset.ttype === 'iou') return;
    // Back to the usual form, keeping the amount, note and day.
    const x = read();
    txnForm(null, { type: b.dataset.ttype, ...(raw() ? { amount: raw() } : {}), currency: cur, note: x.note, date: x.date });
  });

  if ($('#iSplit')) $('#iSplit').addEventListener('click', () => splitProjectSheet(splitOfItem(d.splitItemId).id, { back: () => iouForm((money.ious || []).find((x) => x.id === d.id) || o, {}, opts) }));
  const check = (x) => {
    if (!(raw() > 0)) { toast('กรุณาใส่จำนวนเงิน'); $('#iAmount').focus(); return false; }
    if (!(x.amount > 0)) { toast('ยังไม่ได้อัตราแลกเปลี่ยน ลองกดบันทึกอีกครั้ง'); paintFx(); return false; }
    if (!x.person) { toast('กรุณาใส่ชื่อคน'); $('#iPerson').focus(); return false; }
    if (!x.date) { toast('กรุณาเลือกวันที่'); return false; }
    if (x.card && !x.card.name) { toast('กรุณาใส่ชื่อบัตร'); $('#iCardName').focus(); return false; }
    return true;
  };
  const clean = (x) => {
    const out = { id: x.id, dir: x.dir, kind: x.kind, person: x.person.slice(0, 80), amount: Math.round(x.amount * 100) / 100, date: x.date, repaid: x.repaid };
    // Kept on the row in the app (the server keeps its own copy of both).
    if (x.roundId) out.roundId = x.roundId;
    if (x.splitItemId) out.splitItemId = x.splitItemId;
    if (x.due) out.due = x.due;
    if (x.fx) out.fx = x.fx;
    if (x.note) out.note = x.note.slice(0, 300);
    if (x.dir === 'owed' && x.card && x.card.name) {
      out.card = { name: x.card.name.slice(0, 60) };
      if (x.card.cutDay) out.card.cutDay = x.card.cutDay;
      if (x.card.dueDay) out.card.dueDay = x.card.dueDay;
      if (x.card.billId) out.card.billId = x.card.billId;
    }
    return out;
  };
  $('#iSave').addEventListener('click', () => {
    const x = read();
    if (!check(x)) return;
    saveIou(clean(x));
    render();
    toast(isNew ? `จดแล้ว ${baht(x.amount)} · ${iouLine(x)}` : 'บันทึกแล้ว');
    back();
  });
  if (isNew) {
    if (!preset.amount) setTimeout(() => $('#iAmount') && $('#iAmount').focus(), 300);
    return;
  }
  $('#iRepaid').addEventListener('click', (e) => {
    const b = e.target.closest('[data-unpay]');
    if (!b) return;
    d.repaid = d.repaid.filter((r) => r.id !== b.dataset.unpay);
    saveIou(clean(read()));
    render(); paint();
    toast('ลบการคืนแล้ว รายการในกระเป๋าเงิน (ถ้ามี) ยังอยู่');
  });
  if ($('#iFiles')) {
    const paintFiles = () => { if ($('#iFiles')) $('#iFiles').innerHTML = iouFileRows(iouFilesOf(d.id)) || '<div class="muted pad">ยังไม่มีไฟล์</div>'; };
    paintFiles();
    iouLoadFiles().then(paintFiles);
    $('#iFile').addEventListener('change', async (e) => {
      const fs = [...e.target.files];
      e.target.value = '';
      if (!fs.length) return;
      const x = read();
      if (!check(x)) return;
      saveIou(clean(x));
      await cloud.queue;
      toast('กำลังอัปโหลด…');
      const n = await iouUploadFiles([d.id], fs, 'receipt');
      if (n) { toast(`แนบแล้ว ${n} ไฟล์`); render(); }
      paintFiles();
    });
    $('#iFiles').addEventListener('click', async (e) => {
      const del = e.target.closest('[data-fdel]');
      if (del) {
        const f = (iouFiles || []).find((x) => x.id === del.dataset.fdel);
        if (!f || !(await glassConfirm({ title: 'ลบไฟล์นี้?', text: f.iouIds.length > 1 ? `${f.name} แนบไว้กับ ${f.iouIds.length} รายการ จะหายจากทุกรายการและจากลิงก์` : `${f.name} จะหายจากลิงก์ด้วย`, ok: 'ลบไฟล์' }))) return;
        try { await api('DELETE', `/iou-files/${f.id}`); iouFiles = iouFiles.filter((x) => x.id !== f.id); paintFiles(); render(); toast('ลบไฟล์แล้ว'); } catch (err) { toast(cloudErr(err)); }
        return;
      }
      const op = e.target.closest('[data-fopen]');
      if (op) iouOpenFile((iouFiles || []).find((x) => x.id === op.dataset.fopen));
    });
  }
  $('#iRepay').addEventListener('click', () => {
    const x = read();
    if (!check(x)) return;
    // Keep any edits made above before stepping into the repayment.
    saveIou(clean(x));
    iouRepaySheet(clean(x), opts);
  });
  if ($('#iShare')) $('#iShare').addEventListener('click', () => {
    const x = read();
    if (!check(x)) return;
    saveIou(clean(x));
    render();
    iouShareSheet(x.person, { back: () => iouForm((money.ious || []).find((y) => y.id === x.id) || clean(x), {}, opts) });
  });
  $('#iDel').addEventListener('click', () => {
    confirmDelete('ลบรายการติดเงินนี้?', `${iouLine(d)} ${baht(d.amount)}`, () => {
      deleteIou(d);
      render(); toast('ลบแล้ว');
      back();
    });
  });
}

// Money came back (or I paid back): all of it or part. Optionally also recorded in a wallet,
// through the usual add sheet, as income (รับคืนเงินยืม) or an expense.
function iouRepaySheet(o, opts = {}) {
  const left = iouLeft(o);
  const owed = o.dir === 'owed';
  openSheet(`
    <div class="sheet-head">
      <button class="close-x" id="rpBack" aria-label="กลับ"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M15 6l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
      <h2>${owed ? 'ได้รับเงินคืน' : 'คืนเงินแล้ว'}</h2>
      <span class="sheet-head-pad"></span>
    </div>
    <div class="iou-say"><span class="iou-ico ${o.dir}">${IOU_EMOJI[o.dir]}</span><span>${esc(iouLine(o))} <b>${baht(o.amount)}</b>${o.note ? ` · ${esc(o.note)}` : ''}</span></div>
    <div class="form tx-rows">
      <div class="tr tr-amt ${owed ? 'iou-owed' : 'exp'}">
        <div class="tr-ico"><span class="cur-chip">THB</span></div>
        <div class="tr-body"><label class="tr-lab" for="rpAmt">${owed ? 'ได้คืน' : 'คืนไป'} (ค้าง ${baht(left)})</label><input id="rpAmt" inputmode="decimal" value="${left}"></div>
      </div>
      <div class="tr"><div class="tr-ico">${svgIcon('cal')}</div>
        <div class="tr-body"><label for="rpDate">วันที่</label><span style="flex:1"></span><label class="date-pill iou-rp"><span id="rpDateTxt"></span><input type="date" id="rpDate" value="${dateStr(new Date())}" aria-label="วันที่"></label></div></div>
      <div class="tr"><div class="tr-ico">${svgIcon('wallet')}</div>
        <div class="tr-body"><label for="rpTx">${owed ? 'ลงเป็นรายรับในกระเป๋าเงิน' : 'ลงเป็นรายจ่ายจากกระเป๋าเงิน'}</label><span style="flex:1"></span><label class="switch"><input type="checkbox" id="rpTx"><span></span></label></div></div>
    </div>
    <p class="hint" id="rpHint">${owed
      ? 'เปิดถ้าเงินเข้ากระเป๋าเงินจริง จะเปิดหน้าเพิ่มรายรับ (หมวดรับคืนเงินยืม) ให้ตรวจก่อนบันทึก'
      : 'เปิดถ้าเงินออกจากกระเป๋าเงินจริง จะเปิดหน้าเพิ่มรายจ่ายให้เลือกหมวดหมู่ก่อนบันทึก'}</p>
    <div class="save-bar"><button type="button" class="save-pill" id="rpSave">บันทึกการคืน</button></div>
  `);
  const paintDate = () => { const v = $('#rpDate').value; $('#rpDateTxt').textContent = v ? thDate(v) : 'เลือกวันที่'; };
  paintDate();
  $('#rpDate').addEventListener('change', paintDate);
  const reopen = () => { const cur = (money.ious || []).find((x) => x.id === o.id); if (cur) iouForm(cur, {}, opts); else closeSheet(); };
  $('#rpBack').addEventListener('click', reopen);
  $('#rpSave').addEventListener('click', () => {
    const amt = Math.round(num($('#rpAmt').value) * 100) / 100;
    if (!(amt > 0)) { toast('กรุณาใส่จำนวนเงิน'); $('#rpAmt').focus(); return; }
    if (amt > left + 0.004) { toast(`คืนได้ไม่เกิน ${baht(left)}`); return; }
    const date = $('#rpDate').value || dateStr(new Date());
    const pay = { id: newId(), date, amount: amt };
    const save = () => {
      const cur = (money.ious || []).find((x) => x.id === o.id) || o;
      saveIou({ ...cur, repaid: [...(cur.repaid || []), pay] });
      render();
    };
    save();
    const doneNow = amt >= left - 0.004;
    if (!$('#rpTx').checked) {
      toast(doneNow ? 'คืนครบแล้ว 🎉' : `บันทึกแล้ว ค้างอีก ${baht(Math.round((left - amt) * 100) / 100)}`);
      reopen();
      return;
    }
    // Record the money in a wallet with the usual form; link it back when saved.
    const note = owed ? `${o.person} คืนเงิน${o.note ? ` ${o.note}` : ''}` : `คืนเงิน ${o.person}${o.note ? ` ${o.note}` : ''}`;
    txnForm(null, { type: owed ? 'income' : 'expense', amount: amt, date, note, ...(owed ? { category: 'debt_collect' } : {}) }, {
      noIou: true,
      hint: `🤝 จากรายการติดเงิน: ${iouLine(o)}`,
      onSaved: (t) => {
        const cur = (money.ious || []).find((x) => x.id === o.id);
        if (!cur) return;
        saveIou({ ...cur, repaid: (cur.repaid || []).map((r) => (r.id === pay.id ? { ...r, txnId: t.id } : r)) });
      },
    });
  });
}


/* ---------- Share link (ลิงก์ให้คนที่ติดเงิน) ----------
   One link per person: centel.app/iou/<slug>-<token>. They see only what they owe me, which
   card it went on, when that card is cut and when to pay back; plus my nickname and, if I add
   one, a PromptPay QR. Never my wallets, other people, or what I owe them. */

/* ---------- Receipts and ticking several paid (migration 054) ----------
   Files (PDF / JPEG / PNG) sit in my account; each belongs to one or more items. A slip
   added while ticking several items paid belongs to all of them. The person's link lists
   each item's files to open or download. */

let iouFiles = null; // [{ id, iouIds, kind, name, type, size, createdAt }] once loaded
const iouFilesOf = (id) => (iouFiles || []).filter((f) => f.iouIds.includes(id));
async function iouLoadFiles() {
  if (!isCloud()) return [];
  try { iouFiles = (await api('GET', '/iou-files')).files || []; } catch (e) { iouFiles = iouFiles || []; }
  return iouFiles;
}
const IOU_FILE_OK = /^(application\/pdf|image\/(jpeg|png|webp|heic))$/;
const iouFileType = (f) => f.type || (/\.pdf$/i.test(f.name) ? 'application/pdf' : /\.png$/i.test(f.name) ? 'image/png' : /\.hei[cf]$/i.test(f.name) ? 'image/heic' : 'image/jpeg');
// Uploads each file for these items; returns how many went up.
async function iouUploadFiles(ids, files, kind) {
  let n = 0;
  for (const f of files) {
    const type = iouFileType(f);
    if (!IOU_FILE_OK.test(type)) { toast(`${f.name}: แนบได้เฉพาะ PDF หรือรูป`); continue; }
    if (f.size > 10 * 1024 * 1024) { toast(`${f.name}: ไฟล์ใหญ่เกิน 10 MB`); continue; }
    try {
      const res = await fetch(`/api/iou-files?ious=${ids.join(',')}&kind=${kind}&name=${encodeURIComponent(f.name)}`, {
        method: 'POST', credentials: 'same-origin', headers: { 'content-type': type, 'x-centel': '1' }, body: f,
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(j.error || `http_${res.status}`), { status: res.status });
      iouFiles = [...(iouFiles || []), j.file];
      n++;
    } catch (e) { toast(e.message === 'storage_disabled' ? 'ที่เก็บไฟล์ยังไม่พร้อม' : `อัปโหลด ${f.name} ไม่สำเร็จ`); }
  }
  return n;
}
const iouFileIco = (f) => (f.type === 'application/pdf' ? '📄' : '🖼️');
const iouFileSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
function iouFileRows(files) {
  return files.map((f) => `
    <div class="item iou-file">
      <button type="button" class="iou-file-open" data-fopen="${f.id}"><div class="ico round">${iouFileIco(f)}</div>
        <div class="main"><div class="name">${esc(f.name)}</div><div class="sub">${f.kind === 'slip' ? 'สลิปโอน' : 'ใบเสร็จ'} · ${iouFileSize(f.size)}${f.iouIds.length > 1 ? ` · ใช้กับ ${f.iouIds.length} รายการ` : ''}</div></div></button>
      <button type="button" class="round-btn bare" data-fdel="${f.id}" aria-label="ลบไฟล์">${svgIcon('trash', 'svg-i sm')}</button>
    </div>`).join('');
}
// Opens a file in an overlay inside the app (a new tab would leave the iOS app without the sign-in).
async function iouOpenFile(f) {
  if (!f) return;
  const v = document.createElement('div');
  v.className = 'slipview on iou-fileview';
  v.innerHTML = `<div class="sv-scroll"><div class="sv-spin"></div></div><button type="button" class="sv-close" aria-label="ปิด">✕</button>`;
  document.body.appendChild(v);
  let url = '';
  const close = () => { v.remove(); if (url) URL.revokeObjectURL(url); };
  v.querySelector('.sv-close').addEventListener('click', close);
  try {
    const res = await fetch(`/api/iou-files/${f.id}`, { credentials: 'same-origin' });
    if (!res.ok) throw new Error('http');
    url = URL.createObjectURL(await res.blob());
    v.querySelector('.sv-scroll').innerHTML = f.type === 'application/pdf'
      ? `<iframe class="iou-pdf" src="${url}" title="${esc(f.name)}"></iframe>`
      : `<img src="${url}" alt="${esc(f.name)}">`;
  } catch (e) { close(); toast('เปิดไฟล์ไม่ได้'); }
}

// Several of one person's items paid at once: the date, and optionally the slip(s) for them.
function iouPaySheet(ids, opts = {}) {
  const items = ids.map((id) => (money.ious || []).find((o) => o.id === id)).filter(Boolean);
  if (!items.length) return;
  const total = Math.round(items.reduce((t, o) => t + iouLeft(o), 0) * 100) / 100;
  let files = [];
  openSheet(`
    <div class="sheet-head">
      <button class="close-x" id="ipBack" aria-label="กลับ"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M15 6l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
      <h2>จ่ายแล้ว ${items.length} รายการ</h2><span class="sheet-head-pad"></span></div>
    <div class="iou-pay-total"><span translate="no">${esc(items[0].person)}</span> คืนเงิน<b>${baht(total)}</b></div>
    <div class="card list-card">${items.map((o) => `<div class="item"><div class="main"><div class="name">${esc(o.note || (o.kind === 'advance' ? 'สำรองจ่าย' : 'ยืมเงิน'))}</div><div class="sub">${thDate(o.date)}</div></div><div class="right"><div class="amt">${baht(iouLeft(o))}</div></div></div>`).join('')}</div>
    <div class="form tx-rows">
      <div class="tr tr-date"><div class="tr-ico">${svgIcon('cal')}</div>
        <div class="tr-body"><label for="ipDate">วันที่ได้รับเงิน</label><span style="flex:1"></span><input type="date" id="ipDate" value="${dateStr(new Date())}"></div></div>
      <div class="tr"><div class="tr-ico">📎</div>
        <div class="tr-body col"><label class="iou-attach link-btn strong">＋ แนบสลิป / ใบเสร็จ (PDF, JPEG)<input type="file" id="ipFile" accept="application/pdf,image/jpeg,image/png,image/heic,image/webp" multiple hidden></label>
          <div class="iou-pick-files" id="ipFiles"></div></div></div>
    </div>
    <p class="hint">ทุกรายการที่เลือกจะเปลี่ยนเป็นคืนครบแล้ว ไฟล์ที่แนบจะอยู่กับทุกรายการ และขึ้นในลิงก์ที่ส่งให้ <span translate="no">${esc(items[0].person)}</span></p>
    <div class="save-bar"><button type="button" class="save-pill" id="ipSave">บันทึกว่าจ่ายแล้ว</button></div>`);
  const paintFiles = () => { $('#ipFiles').innerHTML = files.map((f, i) => `<span class="chip">${iouFileIco({ type: iouFileType(f) })} ${esc(f.name)} <button type="button" data-rm="${i}" aria-label="เอาออก">✕</button></span>`).join(''); };
  $('#ipBack').addEventListener('click', () => (opts.back ? opts.back() : closeSheet()));
  $('#ipFile').addEventListener('change', (e) => { files = [...files, ...e.target.files].slice(0, 10); e.target.value = ''; paintFiles(); });
  $('#ipFiles').addEventListener('click', (e) => { const b = e.target.closest('[data-rm]'); if (b) { files.splice(Number(b.dataset.rm), 1); paintFiles(); } });
  $('#ipSave').addEventListener('click', async (e) => {
    const btn = e.target;
    btn.disabled = true;
    try {
      await cloud.queue;
      const r = await api('POST', '/iou-pay', { ids: items.map((o) => o.id), date: $('#ipDate').value });
      (r.ious || []).forEach((o) => upsert(money.ious, o));
      if (files.length) { btn.textContent = 'กำลังอัปโหลด…'; await iouUploadFiles(items.map((o) => o.id), files, 'slip'); }
      render();
      toast(`จ่ายแล้ว ${items.length} รายการ · ${baht(total)}`);
      if (opts.done) opts.done(); else closeSheet();
    } catch (err) { btn.disabled = false; toast(cloudErr(err)); }
  });
}

const IOU_LINK_SVG = '<svg class="svg-i sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1.2 1.2M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1.2-1.2"/></svg>';
let iouShares = null; // [{ id, person, slug, token, path, promptpay, views, viewedAt }] once loaded
const iouKey = (s) => String(s || '').trim().toLowerCase();
const iouShareFor = (person) => (iouShares || []).find((x) => iouKey(x.person) === iouKey(person)) || null;
const iouShareUrl = (sh) => `${location.origin}${sh.path}`;
async function iouLoadShares() {
  try { iouShares = (await api('GET', '/iou-shares')).shares || []; } catch (e) { iouShares = iouShares || []; }
  return iouShares;
}
// What the page will show them, worked out here the same way as the server does.
// Items in a Split บิล project live on that project's link, not the person's main link
// (unless they were already billed in a round there).
const iouOnMainLink = (o) => !o.splitItemId || !!o.roundId;
function iouShareSummary(person) {
  const mine = (money.ious || []).filter((o) => o.dir === 'owed' && iouOpen(o) && iouKey(o.person) === iouKey(person));
  const items = mine.filter(iouOnMainLink)
    .sort((a, b) => (iouPayBy(a) || '9999').localeCompare(iouPayBy(b) || '9999') || a.date.localeCompare(b.date));
  const total = Math.round(items.reduce((s, o) => s + iouLeft(o), 0) * 100) / 100;
  const next = items.map(iouPayBy).filter(Boolean).sort()[0] || '';
  const inSplit = mine.filter((o) => !iouOnMainLink(o));
  return { items, total, next, inSplit };
}
const iouSlug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9_]+/g, '').slice(0, 24);

async function iouShareSheet(person, opts = {}) {
  const back = () => (opts.back ? opts.back() : closeSheet());
  const head = `<div class="sheet-head">
      <button class="close-x" id="shBack" aria-label="กลับ"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M15 6l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
      <h2>ลิงก์ให้ <span translate="no">${esc(person)}</span></h2><span class="sheet-head-pad"></span></div>`;
  if (!isCloud()) {
    openSheet(`${head}<div class="card empty-card"><div class="e-ico">🔗</div><b>เข้าสู่ระบบก่อน</b>
      <div class="muted small">ลิงก์ต้องอ่านข้อมูลจากบัญชีของคุณ จึงใช้ได้เมื่อเข้าสู่ระบบแล้ว</div></div>`);
    $('#shBack').addEventListener('click', back);
    return;
  }
  if (!iouShares) await iouLoadShares();
  const sh = iouShareFor(person);
  const sum = iouShareSummary(person);
  const lastPp = (() => { try { return localStorage.getItem('iou.promptpay') || ''; } catch (e) { return ''; } })();
  const preview = `
    <div class="section-row"><span>สิ่งที่ <span translate="no">${esc(person)}</span> เห็น</span><b class="iou-net owed">${baht(sum.total)}</b></div>
    <div class="card list-card iou-share-preview">
      ${sum.items.length ? sum.items.map((o) => iouRow(o)).join('') : '<div class="muted pad">ไม่มียอดค้าง หน้านี้จะขึ้นว่าจ่ายครบแล้ว</div>'}
    </div>
    ${sum.inSplit.length ? `<p class="hint">🧳 อีก ${sum.inSplit.length} รายการ (${baht(Math.round(sum.inSplit.reduce((s, o) => s + iouLeft(o), 0) * 100) / 100)}) อยู่ในโปรเจกต์ Split บิล จึงแสดงในลิงก์ของโปรเจกต์แทน</p>` : ''}
    <p class="hint">🔒 เขาเห็นเฉพาะรายการที่เขาติดคุณ (ค่าอะไร ยอดค้าง วันที่ บัตรที่ใช้ วันตัดรอบ และวันที่ควรคืน) กับชื่อเล่นของคุณ ไม่เห็นกระเป๋าเงิน รายการอื่น หรือคนอื่น</p>`;
  const fields = (s) => `
    <div class="form tx-rows">
      <div class="tr"><div class="tr-ico">${IOU_LINK_SVG}</div>
        <div class="tr-body"><label for="shSlug" class="iou-slug-pre">centel.app/iou/</label><input id="shSlug" value="${esc(s ? s.slug : iouSlug(person))}" placeholder="ชื่อในลิงก์ (a-z)" autocapitalize="off" autocomplete="off" spellcheck="false" translate="no"></div></div>
      <div class="tr"><div class="tr-ico">${svgIcon('bank')}</div>
        <div class="tr-body"><input id="shPp" inputmode="numeric" value="${esc(s ? s.promptpay : lastPp)}" placeholder="พร้อมเพย์ (ไม่ใส่ก็ได้)" aria-label="พร้อมเพย์"></div></div>
      <div class="tr"><div class="tr-ico">💬</div>
        <div class="tr-body"><textarea id="shNote" rows="3" maxlength="500" placeholder="ข้อความถึง ${esc(person)} (ไม่ใส่ก็ได้) เช่น รอบนี้ขอก่อนวันที่ 30 นะ" aria-label="ข้อความถึงผู้รับ">${esc(s ? s.note || '' : '')}</textarea></div></div>
    </div>
    <p class="hint">ข้อความจะขึ้นด้านบนสุดของหน้า แก้หรือลบได้ตลอด · ชื่อในลิงก์ใช้ได้เฉพาะ a-z และตัวเลข ใส่ไว้ให้จำง่ายเท่านั้น ส่วนที่เปิดหน้าได้คือรหัสลับต่อท้าย · ใส่พร้อมเพย์ (เบอร์มือถือหรือเลขบัตรประชาชน) เพื่อให้หน้าแสดง QR พร้อมยอด</p>`;
  const readFields = () => {
    const pp = $('#shPp').value.replace(/\D/g, '');
    if (pp && ![10, 13, 15].includes(pp.length)) { toast('พร้อมเพย์ต้องเป็นเบอร์ 10 หลัก หรือเลข 13 หลัก'); $('#shPp').focus(); return null; }
    try { localStorage.setItem('iou.promptpay', pp); } catch (e) { /* private mode */ }
    return { person, slug: iouSlug($('#shSlug').value), promptpay: pp, note: $('#shNote').value };
  };
  const save = async (body, msg) => {
    try {
      const r = await api('POST', '/iou-shares', body);
      iouShares = [...(iouShares || []).filter((x) => x.id !== r.share.id), r.share];
      if (msg) toast(msg);
      iouShareSheet(person, opts);
      return r.share;
    } catch (e) { toast(cloudErr(e)); return null; }
  };

  if (!sh) {
    openSheet(`${head}
      <div class="iou-share-intro"><div class="e-ico">🔗</div>
        <b>ส่งลิงก์ให้ <span translate="no">${esc(person)}</span> ดูยอดที่ค้าง</b>
        <div class="muted small">เปิดดูได้โดยไม่ต้องสมัครหรือเข้าสู่ระบบ ยอดอัปเดตตามที่คุณจดในแอป บอกว่าแต่ละยอดอยู่บัตรใบไหน ตัดรอบวันไหน และควรคืนภายในวันไหน</div></div>
      ${fields(null)}
      <button class="btn" id="shOn">สร้างลิงก์</button>
      ${preview}`);
    $('#shBack').addEventListener('click', back);
    $('#shOn').addEventListener('click', async (e) => {
      const body = readFields();
      if (!body) return;
      e.target.disabled = true;
      if (!(await save(body, 'สร้างลิงก์แล้ว'))) e.target.disabled = false;
    });
    return;
  }

  const url = iouShareUrl(sh);
  const when = (ts) => { const d = new Date(ts); return `${thDate(dateStr(d))} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  openSheet(`${head}
    <div class="card iou-link-card">
      <div class="iou-link-url" translate="no">${esc(url.replace(/^https?:\/\//, ''))}</div>
      <div class="muted small">${sh.views ? `เปิดดูแล้ว ${sh.views} ครั้ง · ล่าสุด ${when(sh.viewedAt)}` : 'ยังไม่มีใครเปิดลิงก์นี้'}</div>
      <div class="iou-link-btns">
        <button type="button" class="btn" id="shSend">ส่งลิงก์</button>
        <button type="button" class="btn ghost" id="shCopy">คัดลอก</button>
        <button type="button" class="btn ghost" id="shView">ดูหน้า</button>
      </div>
    </div>
    <div id="shRounds"></div>
    ${preview}
    <div class="section-row"><span>ตั้งค่าลิงก์</span></div>
    ${fields(sh)}
    <button class="btn ghost" id="shSave">บันทึกการตั้งค่า</button>
    <button class="btn ghost" id="shNew">🔄 เปลี่ยนเป็นลิงก์ใหม่ (ลิงก์เดิมใช้ไม่ได้)</button>
    <button class="btn danger" id="shOff">ปิดลิงก์</button>`);
  $('#shBack').addEventListener('click', back);
  $('.iou-share-preview').addEventListener('click', (e) => {
    const row = e.target.closest('[data-iou]');
    const o = row && (money.ious || []).find((x) => x.id === row.dataset.iou);
    if (o) iouForm(o, {}, { back: () => iouShareSheet(person, opts) });
  });
  const message = () => `${person} ยอดค้าง ${baht(sum.total)}${sum.next ? ` · คืนภายใน ${thDate(sum.next)}` : ''}\nดูรายการ: ${url}`;
  $('#shSend').addEventListener('click', async () => {
    try {
      if (navigator.share) await navigator.share({ text: message() });
      else { await navigator.clipboard.writeText(message()); toast('คัดลอกข้อความพร้อมลิงก์แล้ว'); }
    } catch (e) { /* cancelled */ }
  });
  $('#shCopy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(url); toast('คัดลอกลิงก์แล้ว'); } catch (e) { prompt('คัดลอกลิงก์', url); }
  });
  $('#shView').addEventListener('click', () => window.open(`${url}#preview`, '_blank', 'noopener'));
  iouPaintRounds(person, sh, opts);
  $('#shSave').addEventListener('click', () => { const b = readFields(); if (b) save(b, 'บันทึกแล้ว'); });
  $('#shNew').addEventListener('click', async () => {
    if (!(await glassConfirm({ title: 'เปลี่ยนเป็นลิงก์ใหม่?', text: 'ลิงก์เดิมที่ส่งไปแล้วจะเปิดไม่ได้ทันที ต้องส่งลิงก์ใหม่ให้อีกครั้ง', ok: 'เปลี่ยนลิงก์' }))) return;
    const b = readFields();
    if (b) save({ ...b, renew: true }, 'เปลี่ยนลิงก์แล้ว ส่งลิงก์ใหม่ให้อีกครั้ง');
  });
  $('#shOff').addEventListener('click', async () => {
    if (!(await glassConfirm({ title: 'ปิดลิงก์?', text: `ลิงก์ที่ส่งให้ ${person} จะเปิดไม่ได้อีก รายการติดเงินยังอยู่ครบ`, ok: 'ปิดลิงก์' }))) return;
    try {
      await api('DELETE', `/iou-shares/${sh.id}`);
      iouShares = (iouShares || []).filter((x) => x.id !== sh.id);
      toast('ปิดลิงก์แล้ว');
      iouShareSheet(person, opts);
    } catch (e) { toast(cloudErr(e)); }
  });
}

/* ---------- Collection rounds (server/migrations/056_iou_rounds.sql) ----------
   On a person's link I close a round (ปิดรอบเรียกเก็บ): what they owe me that is not in a round
   yet becomes one statement with a number, a reference like NAN-03, a pay-by date and a note.
   Each round has its own page under their link (/r/<no>) that they keep for their own books.
   The round keeps the amounts as billed; paid or not comes from the items (ติ๊กจ่าย as usual). */
const IOU_ROUND_ST = { open: 'รอชำระ', partial: 'จ่ายบางส่วน', paid: '✓ จ่ายครบแล้ว', void: 'ยกเลิกแล้ว' };
const iouRoundUrl = (sh, r) => `${iouShareUrl(sh)}/r/${r.no}`;
const iouRoundTag = (r) => (r.overdue ? '<span class="iou-rst late">เลยกำหนด</span>' : `<span class="iou-rst ${r.status}">${IOU_ROUND_ST[r.status] || ''}</span>`);
const iouBack = (id) => `<button class="close-x" id="${id}" aria-label="กลับ"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M15 6l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg></button>`;

async function iouLoadRounds(person) {
  return (await api('GET', `/iou-rounds?person=${encodeURIComponent(person)}`)).rounds || [];
}
// Items they still owe me that are not in a (not cancelled) round yet.
function iouUnbilled(person, rounds) {
  const billed = new Set();
  rounds.filter((r) => r.status !== 'void').forEach((r) => r.items.forEach((x) => billed.add(x.id)));
  return iouShareSummary(person).items.filter((o) => !billed.has(o.id));
}

async function iouPaintRounds(person, sh, opts) {
  let rounds;
  try { rounds = await iouLoadRounds(person); } catch (e) { rounds = null; }
  const box = $('#shRounds');
  if (!box) return;
  if (!rounds) { box.innerHTML = ''; return; }
  const unb = iouUnbilled(person, rounds);
  const unbTotal = Math.round(unb.reduce((t, o) => t + iouLeft(o), 0) * 100) / 100;
  const shown = rounds.filter((r) => r.status !== 'void');
  box.innerHTML = `
    <div class="section-row"><span>รอบเรียกเก็บ</span>${unb.length ? `<button type="button" class="iou-share-btn" id="rdNew">＋ ปิดรอบ ${baht(unbTotal)}</button>` : ''}</div>
    ${shown.length ? `<div class="card list-card">${shown.map((r) => `
      <button type="button" class="item iou-round-row" data-round="${r.no}">
        <div class="ico round iou-ico owed">🧾</div>
        <div class="main"><div class="name">รอบ ${r.no} <small class="iou-ref" translate="no">${esc(r.ref)}</small></div>
          <div class="sub">ปิดรอบ ${thDate(r.closedOn)} · ${r.count} รายการ${r.status === 'paid' ? '' : r.due ? ` · จ่ายภายใน ${thDate(r.due)}` : ''}</div></div>
        <div class="right"><div class="amt">${masked(baht(r.status === 'paid' ? r.total : r.left))}</div>${iouRoundTag(r)}</div>
      </button>`).join('')}</div>` : ''}
    <p class="hint">${shown.length ? '' : 'ยังไม่มีรอบ · '}กด “ปิดรอบ” เพื่อรวมรายการที่ค้างตอนนี้เป็นใบแจ้งยอดหนึ่งรอบ มีเลขอ้างอิงและวันครบกำหนดของตัวเอง ${esc(person)} เปิดดูแต่ละรอบ ดาวน์โหลด Excel หรือพิมพ์เก็บไว้ลงบัญชีของเขาได้${unb.length && shown.length ? ` · ยังไม่เข้ารอบ ${unb.length} รายการ` : ''}</p>`;
  const nb = $('#rdNew');
  if (nb) nb.addEventListener('click', () => iouRoundNewSheet(person, sh, unb, opts));
  box.addEventListener('click', (e) => {
    const row = e.target.closest('[data-round]');
    const r = row && rounds.find((x) => x.no === Number(row.dataset.round));
    if (r) iouRoundSheet(person, sh, r, opts);
  });
}

function iouRoundNewSheet(person, sh, items, opts) {
  const sel = new Set(items.map((o) => o.id));
  const back = () => iouShareSheet(person, opts);
  const firstPayBy = () => items.filter((o) => sel.has(o.id)).map(iouPayBy).filter(Boolean).sort()[0] || '';
  openSheet(`
    <div class="sheet-head">${iouBack('rnBack')}<h2>ปิดรอบเรียกเก็บ</h2><span class="sheet-head-pad"></span></div>
    <div class="iou-pay-total" id="rnTotal"></div>
    <button type="button" class="link-btn iou-pick-all" id="rnAll"></button>
    <div class="card list-card" id="rnList"></div>
    <div class="form tx-rows">
      <div class="tr tr-date"><div class="tr-ico">${svgIcon('cal')}</div>
        <div class="tr-body"><label for="rnDue">จ่ายภายใน</label><span style="flex:1"></span><input type="date" id="rnDue" value="${firstPayBy()}"></div></div>
      <div class="tr"><div class="tr-ico">💬</div>
        <div class="tr-body"><textarea id="rnNote" rows="2" maxlength="500" placeholder="ข้อความในใบรอบนี้ (ไม่ใส่ก็ได้)" aria-label="ข้อความในรอบนี้"></textarea></div></div>
    </div>
    <p class="hint">ยอดในใบจะล็อกตามวันนี้ รายการที่เพิ่มทีหลังจะไปอยู่รอบถัดไป ติ๊กจ่ายได้ตามเดิม สถานะของรอบจะเปลี่ยนเอง</p>
    <div class="save-bar"><button type="button" class="save-pill" id="rnSave"></button></div>`);
  const paint = () => {
    const picked = items.filter((o) => sel.has(o.id));
    const total = Math.round(picked.reduce((t, o) => t + iouLeft(o), 0) * 100) / 100;
    $('#rnTotal').innerHTML = `<span translate="no">${esc(person)}</span> รอบนี้<b>${baht(total)}</b>`;
    $('#rnList').innerHTML = items.map((o) => iouRow(o, sel)).join('');
    $('#rnAll').textContent = picked.length === items.length ? 'ไม่เลือกทั้งหมด' : 'เลือกทั้งหมด';
    $('#rnSave').textContent = picked.length ? `ปิดรอบ ${picked.length} รายการ · ${baht(total)}` : 'เลือกรายการในรอบนี้';
    $('#rnSave').disabled = !picked.length;
  };
  paint();
  $('#rnBack').addEventListener('click', back);
  $('#rnAll').addEventListener('click', () => { if (sel.size === items.length) sel.clear(); else items.forEach((o) => sel.add(o.id)); paint(); });
  $('#rnList').addEventListener('click', (e) => {
    const r = e.target.closest('.iou-item.pickable');
    if (!r) return;
    if (sel.has(r.dataset.iou)) sel.delete(r.dataset.iou); else sel.add(r.dataset.iou);
    paint();
  });
  $('#rnSave').addEventListener('click', async (e) => {
    const btn = e.target;
    if (!sel.size) return;
    btn.disabled = true;
    try {
      await cloud.queue;
      const r = (await api('POST', '/iou-rounds', { person, ids: [...sel], due: $('#rnDue').value || undefined, note: $('#rnNote').value })).round;
      toast(`ปิดรอบ ${r.no} แล้ว · ${r.ref}`);
      iouRoundSheet(person, sh, r, opts, true);
    } catch (err) { btn.disabled = false; toast(err && err.message === 'no_items' ? 'รายการเหล่านี้อยู่ในรอบอื่นแล้ว' : cloudErr(err)); }
  });
}

function iouRoundSheet(person, sh, r, opts, fresh) {
  const url = iouRoundUrl(sh, r);
  const back = () => iouShareSheet(person, opts);
  const voided = r.status === 'void';
  openSheet(`
    <div class="sheet-head">${iouBack('rdBack')}<h2>รอบ ${r.no} · <span translate="no">${esc(person)}</span></h2><span class="sheet-head-pad"></span></div>
    <div class="card iou-link-card">
      <div class="iou-round-top"><b class="iou-ref big" translate="no">${esc(r.ref)}</b>${iouRoundTag(r)}</div>
      <div class="iou-pay-total"><span>${r.status === 'paid' ? 'ยอดรอบนี้' : r.paid > 0 ? `คงค้าง (จาก ${baht(r.total)})` : 'ยอดรอบนี้'}</span><b>${baht(r.status === 'paid' ? r.total : r.left)}</b></div>
      <div class="muted small">ปิดรอบ ${thDate(r.closedOn)} · ${r.count} รายการ${r.paid > 0 && r.status !== 'paid' ? ` · จ่ายแล้ว ${baht(r.paid)}` : ''}</div>
      ${voided ? '' : `<div class="iou-link-url" translate="no">${esc(url.replace(/^https?:\/\//, ''))}</div>
      <div class="iou-link-btns">
        <button type="button" class="btn" id="rdSend">ส่งลิงก์รอบนี้</button>
        <button type="button" class="btn ghost" id="rdCopy">คัดลอก</button>
        <button type="button" class="btn ghost" id="rdView">ดูหน้า</button>
      </div>`}
    </div>
    ${fresh ? `<p class="hint">✓ ปิดรอบแล้ว ส่งลิงก์นี้ให้ ${esc(person)} ได้เลย</p>` : ''}
    <div class="card list-card">${r.items.map((x) => `<div class="item${x.left > 0 ? '' : ' iou-item done'}"><div class="main"><div class="name">${esc(x.note)}</div>
      <div class="sub">${thDate(x.date)}${x.removed ? ' · ลบแล้ว' : x.left > 0 ? (x.paid > 0 ? ` · จ่ายแล้ว ${baht(x.paid)}` : '') : ` · ✓ จ่ายแล้ว${x.paidOn ? ` ${thDate(x.paidOn)}` : ''}`}</div></div>
      <div class="right"><div class="amt">${baht(x.amount)}</div></div></div>`).join('')}</div>
    ${voided ? '' : `
    <div class="form tx-rows">
      <div class="tr tr-date"><div class="tr-ico">${svgIcon('cal')}</div>
        <div class="tr-body"><label for="rdDue">จ่ายภายใน</label><span style="flex:1"></span><input type="date" id="rdDue" value="${esc(r.due || '')}"></div></div>
      <div class="tr"><div class="tr-ico">💬</div>
        <div class="tr-body"><textarea id="rdNote" rows="2" maxlength="500" placeholder="ข้อความในใบรอบนี้ (ไม่ใส่ก็ได้)" aria-label="ข้อความในรอบนี้">${esc(r.note || '')}</textarea></div></div>
    </div>
    <button class="btn ghost" id="rdSave">บันทึกวันที่และข้อความ</button>
    <button class="btn danger" id="rdVoid">ยกเลิกรอบนี้</button>`}`);
  $('#rdBack').addEventListener('click', back);
  if (voided) return;
  const message = () => `${person} ใบแจ้งยอดรอบ ${r.no} (${r.ref}) ${baht(r.status === 'paid' ? r.total : r.left)}${r.due && r.status !== 'paid' ? ` · จ่ายภายใน ${thDate(r.due)}` : ''}\n${url}`;
  $('#rdSend').addEventListener('click', async () => {
    try {
      if (navigator.share) await navigator.share({ text: message() });
      else { await navigator.clipboard.writeText(message()); toast('คัดลอกข้อความพร้อมลิงก์แล้ว'); }
    } catch (e) { /* cancelled */ }
  });
  $('#rdCopy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(url); toast('คัดลอกลิงก์แล้ว'); } catch (e) { prompt('คัดลอกลิงก์', url); }
  });
  $('#rdView').addEventListener('click', () => window.open(`${url}#preview`, '_blank', 'noopener'));
  $('#rdSave').addEventListener('click', async () => {
    try {
      const nr = (await api('PUT', `/iou-rounds/${r.id}`, { due: $('#rdDue').value || '', note: $('#rdNote').value })).round;
      toast('บันทึกแล้ว');
      iouRoundSheet(person, sh, nr, opts);
    } catch (e) { toast(cloudErr(e)); }
  });
  $('#rdVoid').addEventListener('click', async () => {
    if (!(await glassConfirm({ title: `ยกเลิกรอบ ${r.no}?`, text: `หน้าของรอบนี้จะขึ้นว่ายกเลิกแล้ว รายการที่ยังค้างจะกลับไปรอรอบถัดไป เลข ${r.ref} จะไม่ถูกใช้ซ้ำ`, ok: 'ยกเลิกรอบ' }))) return;
    try {
      await api('POST', `/iou-rounds/${r.id}/void`);
      toast(`ยกเลิกรอบ ${r.no} แล้ว`);
      back();
    } catch (e) { toast(cloudErr(e)); }
  });
}
