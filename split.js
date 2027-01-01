'use strict';

/* Split บิล (server/src/splits.js, migrations/057_splits.sql): a named project, like a trip, with
   members who each get their own ID in it (CN69-NAN) and their own page, centel.app/split/<ID>-<token>.
   A cost is put in once and divided between the members who shared it: equally, in proportion,
   by typed amounts, or all on one person. I am the only one who pays in this version, so each
   other member's part becomes a ติดเงิน row they owe me (iou.splitItemId): their usual link,
   rounds, ติ๊กจ่าย and receipts keep working. My own part is only shown (ส่วนของฉัน).
   A member's page shows only their own parts, never the other members' amounts.
   Signed in only: projects live on the server and are loaded when the sheet opens. */

let splits = null; // [{ id, name, icon, code, start, end, status, members: [...], items: [...] }] once loaded
async function splitLoad() {
  try { splits = (await api('GET', '/splits')).projects || []; } catch (e) { splits = splits || []; }
  return splits;
}
const splitFind = (id) => (splits || []).find((p) => p.id === id);
const splitOfItem = (itemId) => (splits || []).find((p) => p.items.some((i) => i.id === itemId));
const splitKeep = (p) => { splits = [...(splits || []).filter((x) => x.id !== p.id), p]; };
function splitApply(rows = [], removed = []) {
  money.ious = (money.ious || []).filter((o) => !removed.includes(o.id));
  rows.forEach((o) => upsert(money.ious, o));
  render();
}
const splitR2 = (n) => Math.round(n * 100) / 100;
const splitMe = (p) => p.members.find((m) => m.isMe);
const splitMember = (p, id) => p.members.find((m) => m.id === id);
const splitUrl = (m) => `${location.origin}${m.path}`;
const SPLIT_METHOD = { equal: 'หารเท่ากัน', ratio: 'ตามสัดส่วน', exact: 'ระบุยอด', one: 'คนเดียวจ่าย' };
// "🇨🇳 CN69" on a ติดเงิน row that came from a project.
function splitTag(o) {
  const p = o && o.splitItemId && splitOfItem(o.splitItemId);
  return p ? `${p.icon ? `${esc(p.icon)} ` : '🧳 '}${esc(p.code)}` : '';
}

// The ติดเงิน row of one member's part of a cost, and what is left of it.
const splitRowOf = (it, m) => (money.ious || []).find((o) => o.splitItemId === it.id && iouKey(o.person) === iouKey(m.person));
function splitLeftOf(p, m) {
  return splitR2(p.items.reduce((t, it) => { const o = splitRowOf(it, m); return t + (o ? iouLeft(o) : 0); }, 0));
}
function splitStats(p) {
  const me = splitMe(p);
  const total = splitR2(p.items.reduce((t, i) => t + i.amount, 0));
  const mine = splitR2(p.items.reduce((t, i) => t + ((i.shares.find((s) => me && s.member === me.id) || {}).amount || 0), 0));
  const owed = splitR2(p.members.filter((m) => !m.isMe).reduce((t, m) => t + splitLeftOf(p, m), 0));
  return { total, mine, owed };
}
const splitDates = (p) => (p.start ? `${thDate(p.start)}${p.end && p.end !== p.start ? `–${thDate(p.end)}` : ''}` : '');

// The same division as the server (splitShares in server/src/splits.js), for the live preview.
function splitShares(method, input, total, fxAmt, members) {
  const c = (n) => Math.round(Number(n) * 100);
  const ids = new Set(members.map((m) => m.id));
  const me = members.find((m) => m.isMe);
  const T = c(fxAmt > 0 ? fxAmt : total);
  let parts = [];
  if (method === 'one') parts = ids.has(input.member) ? [[input.member, T]] : [];
  else if (method === 'exact') parts = Object.keys(input.amounts || {}).filter((k) => ids.has(k) && c(input.amounts[k]) > 0).map((k) => [k, c(input.amounts[k])]);
  else {
    const w = method === 'ratio' ? input.weights || {} : Object.fromEntries((input.members || []).map((k) => [k, 1]));
    const ws = Object.keys(w).filter((k) => ids.has(k) && Number(w[k]) > 0).map((k) => [k, Number(w[k])]);
    const sum = ws.reduce((s, x) => s + x[1], 0);
    parts = ws.map(([k, n]) => [k, Math.floor((T * n) / sum)]);
    if (parts.length) (parts.find((x) => me && x[0] === me.id) || parts[0])[1] += T - parts.reduce((s, x) => s + x[1], 0);
  }
  if (!parts.length) return { shares: [], sum: 0, T };
  const B = c(total);
  const out = parts.map(([member, x]) => ({ member, c: x, b: T ? Math.floor((B * x) / T) : 0 }));
  const sumC = out.reduce((s, x) => s + x.c, 0);
  if (sumC === T) (out.find((x) => me && x.member === me.id) || out[0]).b += B - out.reduce((s, x) => s + x.b, 0);
  return { shares: out.filter((x) => x.c > 0).map((x) => ({ member: x.member, amount: x.b / 100, ...(fxAmt > 0 ? { fx: x.c / 100 } : {}) })), sum: sumC, T };
}

const splitHead = (title, backId, right = '<span class="sheet-head-pad"></span>') => `
  <div class="sheet-head">${backId ? iouBack(backId) : `<button class="close-x" data-action="close" aria-label="ปิด"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg></button>`}
    <h2>${title}</h2>${right}</div>`;
const splitErr = (e) => ({
  member_in_use: 'สมาชิกคนนี้มีส่วนในรายการอยู่ ลบออกจากรายการก่อน',
  has_repaid: 'มีคนจ่ายคืนส่วนนี้แล้ว ลบการคืนในรายการติดเงินก่อน',
  below_repaid: 'ยอดใหม่น้อยกว่าที่จ่ายคืนมาแล้ว',
  exact_mismatch: 'ยอดที่ระบุรวมกันยังไม่เท่ากับยอดบิล',
  no_members: 'เลือกคนที่หารอย่างน้อย 1 คน',
}[e && e.message] || cloudErr(e));

/* ---------- Projects ---------- */

async function splitListSheet(opts = {}) {
  const back = opts.back;
  openSheet(`${splitHead('Split บิล', back ? 'spBack' : '', isCloud() ? '<button class="link-btn strong" id="spNew">＋ สร้าง</button>' : '<span class="sheet-head-pad"></span>')}
    <div id="spBody"><div class="muted pad">กำลังโหลด…</div></div>`);
  if (back) $('#spBack').addEventListener('click', back);
  if (!isCloud()) {
    $('#spBody').innerHTML = `<div class="card empty-card"><div class="e-ico">🧳</div><b>เข้าสู่ระบบก่อน</b>
      <div class="muted small">Split บิลส่งลิงก์ให้เพื่อนแต่ละคน จึงใช้ได้เมื่อเข้าสู่ระบบแล้ว</div></div>`;
    return;
  }
  $('#spNew').addEventListener('click', () => splitProjectForm(null, { back: () => splitListSheet(opts) }));
  if (!splits) await splitLoad();
  if (!$('#spBody')) return;
  const row = (p) => {
    const s = splitStats(p);
    return `<button type="button" class="item split-proj" data-proj="${p.id}">
      <div class="ico round split-ico">${esc(p.icon || '🧳')}</div>
      <div class="main"><div class="name">${esc(p.name)}</div>
        <div class="sub"><span class="iou-ref" translate="no">${esc(p.code)}</span>${splitDates(p) ? ` · ${splitDates(p)}` : ''} · ${p.members.length} คน · ${p.items.length} รายการ</div></div>
      <div class="right">${s.owed > 0 ? `<div class="amt iou-amt owed">${masked(baht(s.owed))}</div><div class="sub">ค้างฉัน</div>` : `<div class="amt">${masked(baht(s.total))}</div><div class="sub">${p.items.length ? '✓ เก็บครบ' : 'ยังไม่มีรายการ'}</div>`}</div>
    </button>`;
  };
  const open = splits.filter((p) => p.status !== 'done'), done = splits.filter((p) => p.status === 'done');
  $('#spBody').innerHTML = splits.length ? `
    ${open.length ? `<div class="card list-card">${open.map(row).join('')}</div>` : ''}
    ${done.length ? `<div class="section-row"><span>จบแล้ว</span></div><div class="card list-card">${done.map(row).join('')}</div>` : ''}
    <p class="hint">แต่ละคนได้ ID และลิงก์ของตัวเอง เห็นเฉพาะส่วนที่ตัวเองต้องจ่าย ไม่เห็นยอดของคนอื่น</p>` : `
    <div class="card empty-card"><div class="e-ico">🧳</div><b>ยังไม่มีโปรเจกต์</b>
      <div class="muted small">สร้างโปรเจกต์ เช่น ทริปเที่ยว ใส่เพื่อนที่ไปด้วย แล้วจดค่าใช้จ่ายครั้งเดียวหารให้ทุกคน แต่ละคนได้ ID และลิงก์เก็บเงินของตัวเอง</div></div>
    <button class="btn" id="spNew2">สร้างโปรเจกต์แรก</button>`;
  if ($('#spNew2')) $('#spNew2').addEventListener('click', () => splitProjectForm(null, { back: () => splitListSheet(opts) }));
  $('#spBody').addEventListener('click', (e) => {
    const r = e.target.closest('[data-proj]');
    if (r) splitProjectSheet(r.dataset.proj, { back: () => splitListSheet(opts) });
  });
}

function splitProjectForm(p, opts = {}) {
  const isNew = !p;
  const d = p ? { ...p, members: p.members.filter((m) => !m.isMe).map((m) => ({ id: m.id, person: m.person, memberId: m.memberId })) }
    : { id: newId(), name: '', icon: '🧳', code: '', start: '', end: '', members: [] };
  const back = () => (opts.back ? opts.back() : closeSheet());
  const people = iouPeople();
  openSheet(`${splitHead(isNew ? 'โปรเจกต์ใหม่' : 'แก้ไขโปรเจกต์', 'pfBack')}
    <div class="form tx-rows">
      <div class="tr"><div class="tr-ico"><input id="pfIcon" class="split-emoji" value="${esc(d.icon || '')}" maxlength="8" aria-label="ไอคอน"></div>
        <div class="tr-body"><input id="pfName" value="${esc(d.name)}" placeholder="ชื่อโปรเจกต์ เช่น ทริปจีน ธ.ค. 69" maxlength="80" aria-label="ชื่อโปรเจกต์"></div></div>
      <div class="tr"><div class="tr-ico">#</div>
        <div class="tr-body"><label for="pfCode">รหัสโปรเจกต์</label><span style="flex:1"></span><input id="pfCode" class="split-code" value="${esc(d.code)}" placeholder="TRIP" maxlength="8" autocapitalize="characters" autocomplete="off" translate="no"></div></div>
      <div class="tr tr-date"><div class="tr-ico">${svgIcon('cal')}</div>
        <div class="tr-body"><input type="date" id="pfStart" value="${esc(d.start || '')}" aria-label="วันเริ่ม"><span class="muted">ถึง</span><input type="date" id="pfEnd" value="${esc(d.end || '')}" aria-label="วันจบ"></div></div>
    </div>
    <div class="section-row"><span>สมาชิก</span><span class="muted small">คุณอยู่ในทุกโปรเจกต์อยู่แล้ว</span></div>
    <div class="card list-card" id="pfMembers"></div>
    <div class="form tx-rows"><div class="tr"><div class="tr-ico">${svgIcon('user')}</div>
      <div class="tr-body col"><div class="split-add"><input id="pfPerson" placeholder="เพิ่มชื่อเพื่อน" autocomplete="off" translate="no"><button type="button" class="iou-share-btn" id="pfAdd">＋ เพิ่ม</button></div>
        ${people.length ? `<div class="chips iou-people" id="pfPeople">${people.map((x) => `<button type="button" class="chip" data-person="${esc(x)}" translate="no">${esc(x)}</button>`).join('')}</div>` : ''}</div></div></div>
    <p class="hint">แต่ละคนได้ ID ในโปรเจกต์นี้ (เช่น CN69-NAN) ใช้เป็นชื่อลิงก์และเลขอ้างอิงตอนโอน</p>
    <div class="save-bar"><button type="button" class="save-pill" id="pfSave">${isNew ? 'สร้างโปรเจกต์' : 'บันทึก'}</button></div>`);
  const code = () => ($('#pfCode').value.toUpperCase().replace(/[^A-Z0-9]+/g, '').slice(0, 8) || $('#pfName').value.toUpperCase().replace(/[^A-Z0-9]+/g, '').slice(0, 6) || 'TRIP');
  const guess = (m) => (m.memberId && m.memberId.startsWith(`${code()}-`) ? m.memberId : iouSlug(m.person) ? `${code()}-${iouSlug(m.person).toUpperCase().slice(0, 10)}` : `${code()}-M… (ได้เลขตอนบันทึก)`);
  const paint = () => {
    $('#pfCode').placeholder = $('#pfName').value.toUpperCase().replace(/[^A-Z0-9]+/g, '').slice(0, 6) || 'TRIP';
    $('#pfMembers').innerHTML = d.members.length ? d.members.map((m, i) => `
      <div class="item split-mrow"><div class="ico round split-ico">${esc(m.person.slice(0, 1).toUpperCase())}</div>
        <div class="main"><div class="name" translate="no">${esc(m.person)}</div><div class="sub" translate="no">${esc(guess(m))}</div></div>
        <button type="button" class="round-btn bare split-rm" data-rm="${i}" aria-label="เอาออก">✕</button></div>`).join('')
      : '<div class="muted pad">ยังไม่มีเพื่อนในโปรเจกต์</div>';
    document.querySelectorAll('#pfPeople [data-person]').forEach((b) => { b.hidden = d.members.some((m) => iouKey(m.person) === iouKey(b.dataset.person)); });
  };
  const add = (name) => {
    const n = String(name || '').trim().slice(0, 80);
    if (!n || d.members.some((m) => iouKey(m.person) === iouKey(n))) return;
    d.members.push({ person: n });
    paint();
  };
  paint();
  $('#pfBack').addEventListener('click', back);
  $('#pfCode').addEventListener('input', paint);
  $('#pfName').addEventListener('input', paint);
  $('#pfAdd').addEventListener('click', () => { add($('#pfPerson').value); $('#pfPerson').value = ''; $('#pfPerson').focus(); });
  $('#pfPerson').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#pfAdd').click(); } });
  if ($('#pfPeople')) $('#pfPeople').addEventListener('click', (e) => { const b = e.target.closest('[data-person]'); if (b) add(b.dataset.person); });
  $('#pfMembers').addEventListener('click', (e) => { const b = e.target.closest('[data-rm]'); if (b) { d.members.splice(Number(b.dataset.rm), 1); paint(); } });
  $('#pfSave').addEventListener('click', async (e) => {
    const name = $('#pfName').value.trim();
    if (!name) { toast('กรุณาใส่ชื่อโปรเจกต์'); $('#pfName').focus(); return; }
    if ($('#pfPerson').value.trim()) add($('#pfPerson').value);
    e.target.disabled = true;
    try {
      const r = await api('PUT', `/splits/${d.id}`, {
        name, icon: $('#pfIcon').value.trim(), code: $('#pfCode').value, start: $('#pfStart').value || undefined, end: $('#pfEnd').value || undefined,
        status: p ? p.status : 'open', members: d.members.map((m) => ({ id: m.id, person: m.person })),
      });
      splitKeep(r.project);
      if (!isNew) await splitLoad();
      toast(isNew ? 'สร้างโปรเจกต์แล้ว' : 'บันทึกแล้ว');
      splitProjectSheet(r.project.id, isNew ? { back: opts.back } : opts.parent || {});
    } catch (err) { e.target.disabled = false; toast(splitErr(err)); }
  });
}

function splitProjectSheet(id, opts = {}) {
  const p = splitFind(id);
  if (!p) { splitListSheet(); return; }
  const back = () => (opts.back ? opts.back() : splitListSheet());
  const s = splitStats(p);
  const me = splitMe(p);
  const others = p.members.filter((m) => !m.isMe);
  const itemRow = (it) => {
    const names = it.shares.map((x) => { const m = splitMember(p, x.member); return m ? (m.isMe ? 'ฉัน' : m.person) : '?'; });
    const all = it.shares.length === p.members.length;
    const sub = it.method === 'one' ? `${esc(names[0] || '')} จ่ายทั้งหมด`
      : `${it.method === 'equal' ? `หาร ${it.shares.length} เท่ากัน` : it.method === 'ratio' ? `หาร ${it.shares.length} ตามสัดส่วน` : `ระบุยอด ${it.shares.length} คน`}${all ? '' : ` · ${esc(names.join(', '))}`}`;
    const fs = splitFilesOfItem(it);
    return `<div class="item" role="button" tabindex="0" data-item="${it.id}">
      <div class="main"><div class="name">${esc(it.note || 'ค่าใช้จ่าย')}</div><div class="sub">${thDate(it.date)} · ${sub}${it.card ? ` · 💳 ${esc(it.card.name)}` : ''}${fs.length ? ` · 📎 ${fs.length}` : ''}</div></div>
      <div class="right"><div class="amt">${masked(baht(it.amount))}</div>${it.fx ? `<div class="amt-fx">${curAmt(it.fx.amt, it.fx.cur)}</div>` : ''}</div>${splitFileRows(fs)}</div>`;
  };
  openSheet(`${splitHead(`${esc(p.icon || '🧳')} ${esc(p.name)}`, 'ppBack', '<button class="link-btn strong" id="ppEdit">แก้ไข</button>')}
    <div class="split-sub muted small"><span class="iou-ref" translate="no">${esc(p.code)}</span>${splitDates(p) ? ` · ${splitDates(p)}` : ''} · ${p.members.length} คน${p.status === 'done' ? ' · จบแล้ว' : ''}</div>
    <div class="split-tiles">
      <div><span>ยอดรวม</span><b>${masked(baht(s.total))}</b></div>
      <div><span>ส่วนของฉัน</span><b>${masked(baht(s.mine))}</b></div>
      <div class="owed"><span>ค้างฉัน</span><b>${masked(baht(s.owed))}</b></div>
    </div>
    <div class="section-row"><span>สมาชิก</span></div>
    <div class="card list-card" id="ppMembers">${others.map((m) => {
      const l = splitLeftOf(p, m);
      return `<div class="item split-mrow"><div class="ico round split-ico">${esc(m.person.slice(0, 1).toUpperCase())}</div>
        <div class="main"><div class="name" translate="no">${esc(m.person)}</div><div class="sub"><span translate="no">${esc(m.memberId)}</span> · ${l > 0 ? `ค้าง ${masked(baht(l))}` : 'ไม่มียอดค้าง'}</div></div>
        <button type="button" class="iou-share-btn${m.views ? ' on' : ''}" data-member="${m.id}">${IOU_LINK_SVG}ลิงก์</button></div>`;
    }).join('')}
      ${me ? `<div class="item split-mrow"><div class="ico round split-ico me">★</div>
        <div class="main"><div class="name" translate="no">${esc(me.person)} (ฉัน)</div><div class="sub"><span translate="no">${esc(me.memberId)}</span> · คนจ่าย</div></div></div>` : ''}
    </div>
    ${others.length ? '' : '<p class="hint">ยังไม่มีเพื่อนในโปรเจกต์ กด “แก้ไข” เพื่อเพิ่ม</p>'}
    <div class="section-row"><span>รายการ (${p.items.length})</span>${p.status === 'done' ? '' : '<button type="button" class="iou-share-btn" id="ppAdd">＋ เพิ่มรายการ</button>'}</div>
    ${p.items.length ? `<div class="card list-card" id="ppItems">${[...p.items].sort((a, b) => b.date.localeCompare(a.date)).map(itemRow).join('')}</div>`
      : '<div class="card empty-card"><div class="e-ico">🧾</div><b>ยังไม่มีรายการ</b><div class="muted small">จดค่าใช้จ่ายครั้งเดียว แล้วเลือกว่าหารกับใคร ส่วนของเพื่อนจะขึ้นเป็นรายการติดเงินของแต่ละคน</div></div>'}
    ${p.status === 'done' ? '' : '<button class="btn ghost" id="ppAdopt">ย้ายรายการติดเงินเดิมเข้าโปรเจกต์</button>'}
    <button class="btn ghost" id="ppDone">${p.status === 'done' ? 'เปิดโปรเจกต์อีกครั้ง' : '✓ จบโปรเจกต์'}</button>
    <button class="btn danger" id="ppDel">ลบโปรเจกต์</button>`);
  const self = () => splitProjectSheet(id, opts);
  $('#ppBack').addEventListener('click', back);
  $('#ppEdit').addEventListener('click', () => splitProjectForm(p, { back: self, parent: opts }));
  $('#ppMembers').addEventListener('click', (e) => { const b = e.target.closest('[data-member]'); if (b) splitMemberSheet(p, splitMember(p, b.dataset.member), { back: self }); });
  if ($('#ppAdd')) $('#ppAdd').addEventListener('click', () => splitItemForm(p, null, { back: self }));
  if ($('#ppItems')) $('#ppItems').addEventListener('click', (e) => { if (splitFileTap(e)) return; const r = e.target.closest('[data-item]'); if (r) splitItemForm(p, p.items.find((i) => i.id === r.dataset.item), { back: self }); });
  splitNeedFiles(() => { if ($('#ppBack')) self(); });
  if ($('#ppAdopt')) $('#ppAdopt').addEventListener('click', () => splitAdoptSheet(p, { back: self }));
  $('#ppDone').addEventListener('click', async () => {
    try {
      const r = await api('PUT', `/splits/${p.id}`, { name: p.name, icon: p.icon, code: p.code, start: p.start, end: p.end, status: p.status === 'done' ? 'open' : 'done', members: others.map((m) => ({ id: m.id, person: m.person })) });
      splitKeep(r.project);
      self();
    } catch (e) { toast(splitErr(e)); }
  });
  $('#ppDel').addEventListener('click', async () => {
    if (!(await glassConfirm({ title: `ลบ ${p.name}?`, text: 'ลิงก์ของทุกคนในโปรเจกต์จะเปิดไม่ได้ รายการติดเงินที่หารไว้ยังอยู่ครบ (เป็นรายการติดเงินธรรมดา)', ok: 'ลบโปรเจกต์' }))) return;
    try {
      await api('DELETE', `/splits/${p.id}`);
      splits = splits.filter((x) => x.id !== p.id);
      money.ious = (money.ious || []).map((o) => (p.items.some((i) => i.id === o.splitItemId) ? { ...o, splitItemId: undefined } : o));
      toast('ลบโปรเจกต์แล้ว');
      back();
    } catch (e) { toast(splitErr(e)); }
  });
}

/* ---------- One member's link ---------- */

// Receipts under a row, like the friend's page: tap the name to view, ⬇︎ to download.
const splitFilesOfItem = (it) => {
  const ids = new Set((money.ious || []).filter((o) => o.splitItemId === it.id).map((o) => o.id));
  return (iouFiles || []).filter((f) => f.iouIds.some((id) => ids.has(id)));
};
const splitFileRows = (fs) => (fs.length ? `<div class="split-files">${fs.map((f) => `<div class="split-file"><button type="button" class="sf-open" data-smfile="${esc(f.id)}">${iouFileIco(f)} <span>${esc(f.name || 'ใบเสร็จ')}</span></button><a class="sf-dl" href="/api/iou-files/${esc(f.id)}?dl=1" download="${esc(f.name || 'receipt')}" data-smdl aria-label="ดาวน์โหลด ${esc(f.name || '')}">⬇︎</a></div>`).join('')}</div>` : '');
// Handles those taps inside a list; returns true when the tap was on a file.
const splitFileTap = (e) => {
  if (e.target.closest('[data-smdl]')) { e.stopPropagation(); return true; }
  const f = e.target.closest('[data-smfile]');
  if (f) { e.stopPropagation(); iouOpenFile((iouFiles || []).find((x) => x.id === f.dataset.smfile)); return true; }
  return false;
};
// Receipts load once; redraw the open sheet when they arrive.
const splitNeedFiles = (redraw) => { if (!iouFiles && isCloud()) iouLoadFiles().then((fs) => { if (fs.length) redraw(); }); };

function splitMemberSheet(p, m, opts = {}) {
  if (!m) return;
  const back = () => (opts.back ? opts.back() : closeSheet());
  const url = splitUrl(m);
  const left = splitLeftOf(p, m);
  const mine = p.items.filter((it) => it.shares.some((x) => x.member === m.id));
  const when = (ts) => { const d = new Date(ts); return `${thDate(dateStr(d))} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  openSheet(`${splitHead(`ลิงก์ให้ <span translate="no">${esc(m.person)}</span>`, 'smBack')}
    <div class="card iou-link-card">
      <div class="iou-round-top"><b class="iou-ref big" translate="no">${esc(m.memberId)}</b><span class="muted small">${esc(p.name)}</span></div>
      <div class="iou-pay-total"><span>ค้างจ่ายฉัน</span><b>${baht(left)}</b></div>
      <div class="iou-link-url" translate="no">${esc(url.replace(/^https?:\/\//, ''))}</div>
      <div class="muted small">${m.views ? `เปิดดูแล้ว ${m.views} ครั้ง · ล่าสุด ${when(m.viewedAt)}` : 'ยังไม่มีใครเปิดลิงก์นี้'}</div>
      <div class="iou-link-btns">
        <button type="button" class="btn" id="smSend">ส่งลิงก์</button>
        <button type="button" class="btn ghost" id="smCopy">คัดลอก</button>
        <button type="button" class="btn ghost" id="smView">ดูหน้า</button>
      </div>
    </div>
    <div class="section-row"><span>สิ่งที่ <span translate="no">${esc(m.person)}</span> เห็น</span></div>
    <div class="card list-card" id="smList">${mine.length ? mine.map((it) => {
      const s = it.shares.find((x) => x.member === m.id);
      const o = splitRowOf(it, m);
      const l = o ? iouLeft(o) : 0;
      const fs = o ? iouFilesOf(o.id) : [];
      return `<div class="item${l > 0 ? '' : ' iou-item done'}"${o ? ` data-smrow="${esc(o.id)}" role="button" tabindex="0"` : ''}><div class="main"><div class="name">${esc(it.note || 'ค่าใช้จ่าย')}</div>
        <div class="sub">${thDate(it.date)} · ยอดเต็ม ${it.fx ? curAmt(it.fx.amt, it.fx.cur) : baht(it.amount)} · หาร ${it.shares.length}${fs.length ? ` · 📎 ${fs.length}` : ''}${l > 0 ? '' : ' · ✓ จ่ายแล้ว'}</div>
</div>
        <div class="right"><div class="amt">${baht(s.amount)}</div>${s.fx ? `<div class="amt-fx">${curAmt(s.fx, it.fx.cur)}</div>` : ''}</div>${splitFileRows(fs)}</div>`;
    }).join('') : '<div class="muted pad">ยังไม่มีส่วนที่ต้องจ่าย</div>'}</div>
    <p class="hint">🔒 ${esc(m.person)} เห็นชื่อโปรเจกต์ ID ของตัวเอง และเฉพาะส่วนของตัวเองในแต่ละรายการ (ยอดเต็ม หารกี่คน ส่วนของเขา ใบเสร็จ) ไม่เห็นยอดของคนอื่น · พร้อมเพย์ใช้ตามที่ตั้งไว้ในลิงก์ติดเงินของ ${esc(m.person)}</p>
    <button class="btn ghost" id="smIou">เปิดรายการติดเงินของ <span translate="no">${esc(m.person)}</span> (ติ๊กจ่าย ใบเสร็จ พร้อมเพย์)</button>
    <button class="btn ghost" id="smNew">🔄 เปลี่ยนเป็นลิงก์ใหม่ (ลิงก์เดิมใช้ไม่ได้)</button>`);
  $('#smBack').addEventListener('click', back);
  const message = () => `${m.person} · ${p.name}\nยอดที่ต้องจ่าย ${baht(left)}\nID ${m.memberId} (ใส่ในบันทึกช่วยจำตอนโอน)\nดูรายการ: ${url}`;
  $('#smSend').addEventListener('click', async () => {
    try {
      if (navigator.share) await navigator.share({ text: message() });
      else { await navigator.clipboard.writeText(message()); toast('คัดลอกข้อความพร้อมลิงก์แล้ว'); }
    } catch (e) { /* cancelled */ }
  });
  $('#smCopy').addEventListener('click', async () => { try { await navigator.clipboard.writeText(url); toast('คัดลอกลิงก์แล้ว'); } catch (e) { prompt('คัดลอกลิงก์', url); } });
  $('#smView').addEventListener('click', () => window.open(`${url}#preview`, '_blank', 'noopener'));
  $('#smIou').addEventListener('click', () => iouShareSheet(m.person, { back: () => splitMemberSheet(p, m, opts) }));
  // Receipts: each ⬇︎ opens the file; tapping the row opens the ติดเงิน item to add or remove them.
  $('#smList').addEventListener('click', (e) => {
    if (splitFileTap(e)) return;
    const row = e.target.closest('[data-smrow]');
    const o = row && (money.ious || []).find((x) => x.id === row.dataset.smrow);
    if (o) iouForm(o, {}, { back: () => splitMemberSheet(p, m, opts) });
  });
  splitNeedFiles(() => { if ($('#smBack')) splitMemberSheet(p, m, opts); });
  $('#smNew').addEventListener('click', async () => {
    if (!(await glassConfirm({ title: 'เปลี่ยนเป็นลิงก์ใหม่?', text: 'ลิงก์เดิมที่ส่งไปแล้วจะเปิดไม่ได้ทันที ต้องส่งลิงก์ใหม่ให้อีกครั้ง', ok: 'เปลี่ยนลิงก์' }))) return;
    try {
      const nm = (await api('POST', `/splits/${p.id}/members/${m.id}/renew`)).member;
      const np = { ...p, members: p.members.map((x) => (x.id === nm.id ? nm : x)) };
      splitKeep(np);
      toast('เปลี่ยนลิงก์แล้ว ส่งลิงก์ใหม่ให้อีกครั้ง');
      splitMemberSheet(np, nm, opts);
    } catch (e) { toast(splitErr(e)); }
  });
}

/* ---------- A cost ---------- */

function splitItemForm(p, it, opts = {}) {
  const isNew = !it;
  const back = () => (opts.back ? opts.back() : closeSheet());
  const me = splitMe(p);
  const d = it ? { ...it, input: { ...it.input } } : { id: newId(), date: dateStr(new Date()), note: '', amount: 0, method: 'equal', input: { members: p.members.map((m) => m.id) }, card: null };
  let method = d.method;
  // What each method's controls hold, kept while switching between them.
  const sel = new Set(method === 'equal' ? d.input.members || [] : p.members.map((m) => m.id));
  const weights = { ...Object.fromEntries(p.members.map((m) => [m.id, 1])), ...(method === 'ratio' ? d.input.weights : {}) };
  const amounts = method === 'exact' ? { ...d.input.amounts } : {};
  let one = method === 'one' ? d.input.member : (p.members.find((m) => !m.isMe) || me || {}).id;
  let cur = (it && it.fx && it.fx.cur) || (typeof travelCurrency === 'function' && travelCurrency()) || 'THB';
  let fxR = it && it.fx ? { rate: it.fx.rate, rateDate: it.fx.date, src: it.fx.src } : null;
  const cards = iouCards();
  if (d.card && !cards.some((c) => iouSameCard(c, d.card))) cards.unshift({ ...d.card });
  openSheet(`${splitHead(isNew ? 'เพิ่มรายการ' : 'แก้ไขรายการ', 'siBack')}
    <div class="split-sub muted small">${esc(p.icon || '🧳')} ${esc(p.name)} · ฉันเป็นคนจ่าย</div>
    <div class="form tx-rows">
      <div class="tr tr-amt iou-owed"><div class="tr-ico"><button type="button" class="cur-chip" id="siCur" aria-label="สกุลเงิน">${esc(cur)}</button></div>
        <div class="tr-body"><label class="tr-lab" for="siAmount">ยอดบิลทั้งหมด</label><input id="siAmount" inputmode="decimal" placeholder="0" value="${it ? (it.fx ? it.fx.amt : it.amount) : ''}"><div class="fx-line" id="siFx" hidden></div></div></div>
      <div class="tr"><div class="tr-ico">${svgIcon('note')}</div>
        <div class="tr-body"><input id="siNote" value="${esc(d.note || '')}" placeholder="ค่าอะไร เช่น ค่ารถ DiDi, ค่าอาหาร" maxlength="300" aria-label="ค่าอะไร"></div></div>
      <div class="tr tr-date"><div class="tr-ico">${svgIcon('cal')}</div>
        <div class="tr-body"><input type="date" id="siDate" value="${esc(d.date)}" aria-label="วันที่"></div></div>
      <div class="tr"><div class="tr-ico">${svgIcon('card')}</div>
        <div class="tr-body col"><span class="tr-lab">จ่ายด้วยบัตรเครดิต</span><div class="chips iou-cards" id="siCards"></div></div></div>
    </div>
    <div class="section-row"><span>หารกับใคร</span></div>
    <div class="seg" id="siMethod">${Object.entries(SPLIT_METHOD).map(([k, v]) => `<button type="button" data-m="${k}">${v}</button>`).join('')}</div>
    <div class="card list-card" id="siWho"></div>
    <div class="iou-say" id="siSay"></div>
    ${isNew ? '' : '<button class="btn danger" id="siDel">ลบรายการ</button>'}
    <div class="save-bar"><button type="button" class="save-pill" id="siSave">${isNew ? 'บันทึกรายการ' : 'บันทึก'}</button></div>`);
  const fee = () => (it && it.fx && it.fx.cur === cur ? it.fx.fee || 0 : fxFee());
  const raw = () => num($('#siAmount').value) || 0;
  const inBaht = () => (cur === 'THB' ? splitR2(raw()) : fxR ? fxThb(raw(), fxR.rate, fee()) : 0);
  const input = () => (method === 'equal' ? { members: [...sel] } : method === 'ratio' ? { weights } : method === 'exact' ? { amounts } : { member: one });
  const fmt = (n) => (cur === 'THB' ? baht(n) : curAmt(n, cur));
  const paintCards = () => {
    $('#siCards').innerHTML = `<button type="button" class="chip ${!d.card ? 'on' : ''}" data-card="-1">ไม่ใช่บัตร</button>`
      + cards.map((k, i) => `<button type="button" class="chip ${d.card && iouSameCard(k, d.card) ? 'on' : ''}" data-card="${i}" translate="no">${esc(k.name)}</button>`).join('');
  };
  const paint = () => {
    document.querySelectorAll('#siMethod [data-m]').forEach((b) => b.classList.toggle('on', b.dataset.m === method));
    const res = splitShares(method, input(), inBaht(), cur === 'THB' ? 0 : raw(), p.members);
    const partOf = (id) => res.shares.find((x) => x.member === id);
    const partTxt = (id) => { const s = partOf(id); return s ? `<b>${s.fx != null ? curAmt(s.fx, cur) : baht(s.amount)}</b>${s.fx != null ? `<small>${baht(s.amount)}</small>` : ''}` : '<span class="muted">—</span>'; };
    const nameCell = (m) => `<div class="main"><div class="name" translate="no">${esc(m.person)}${m.isMe ? ' (ฉัน)' : ''}</div><div class="sub" translate="no">${esc(m.memberId)}</div></div>`;
    const focusId = document.activeElement && document.activeElement.dataset && document.activeElement.dataset.amt;
    $('#siWho').innerHTML = p.members.map((m) => {
      if (method === 'equal') return `<button type="button" class="item iou-item pickable${sel.has(m.id) ? ' picked' : ''}" data-pick="${m.id}"><span class="iou-tick" aria-hidden="true">${sel.has(m.id) ? '✓' : ''}</span>${nameCell(m)}<div class="right split-part">${partTxt(m.id)}</div></button>`;
      if (method === 'one') return `<button type="button" class="item iou-item pickable${one === m.id ? ' picked' : ''}" data-one="${m.id}"><span class="iou-tick" aria-hidden="true">${one === m.id ? '✓' : ''}</span>${nameCell(m)}<div class="right split-part">${partTxt(m.id)}</div></button>`;
      if (method === 'ratio') return `<div class="item">${nameCell(m)}<div class="split-step"><button type="button" data-w="${m.id}" data-d="-1" aria-label="ลด">−</button><span>${weights[m.id] || 0}</span><button type="button" data-w="${m.id}" data-d="1" aria-label="เพิ่ม">＋</button></div><div class="right split-part">${partTxt(m.id)}</div></div>`;
      return `<div class="item">${nameCell(m)}<input class="split-amt" inputmode="decimal" data-amt="${m.id}" value="${amounts[m.id] || ''}" placeholder="0"></div>`;
    }).join('');
    if (focusId) { const el = document.querySelector(`[data-amt="${focusId}"]`); if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } }
    const T = cur === 'THB' ? raw() : raw();
    const mine = me && partOf(me.id);
    let say = '';
    if (method === 'exact' && raw() > 0) {
      const gap = splitR2(T - res.sum / 100);
      say = gap === 0 ? '✓ ยอดรวมตรงกับบิล' : `${gap > 0 ? 'ยังขาด' : 'เกิน'} ${fmt(Math.abs(gap))}`;
    }
    const owedSum = splitR2(res.shares.filter((x) => !me || x.member !== me.id).reduce((t, x) => t + x.amount, 0));
    $('#siSay').innerHTML = raw() > 0 && res.shares.length ? `<span class="iou-ico owed">🫴</span><span>${say ? `${say}<br>` : ''}เพื่อนติดฉันรวม <b>${baht(owedSum)}</b>${mine ? ` · ส่วนของฉัน ${baht(mine.amount)}` : ''}<br><small>ส่วนของเพื่อนแต่ละคนจะขึ้นเป็นรายการติดเงินของคนนั้น</small></span>` : (say ? `<span>${say}</span>` : '');
  };
  let fxSeq = 0;
  const paintFx = async () => {
    const el = $('#siFx');
    if (!el) return;
    if (cur === 'THB') { el.hidden = true; fxR = null; paint(); return; }
    el.hidden = false;
    const seq = ++fxSeq;
    const keep = it && it.fx && it.fx.cur === cur && it.date === $('#siDate').value;
    if (!keep) {
      fxR = null;
      el.textContent = 'กำลังดึงอัตราแลกเปลี่ยน…';
      try { fxR = await fxRate(cur, fxDay($('#siDate').value)); } catch (e) { /* shown below */ }
      if (seq !== fxSeq || !$('#siFx')) return;
    }
    el.innerHTML = fxR ? fxLine(cur, raw(), fxR, fee()) : 'ดึงอัตราแลกเปลี่ยนไม่ได้ ลองใหม่อีกครั้ง';
    paint();
  };
  paintCards();
  paint();
  paintFx();
  $('#siBack').addEventListener('click', back);
  $('#siCur').addEventListener('click', () => currencyPicker(cur, (code) => { cur = code; $('#siCur').textContent = code; paintFx(); }));
  $('#siAmount').addEventListener('input', () => { if (cur !== 'THB' && fxR) $('#siFx').innerHTML = fxLine(cur, raw(), fxR, fee()); paint(); });
  $('#siDate').addEventListener('change', paintFx);
  $('#siCards').addEventListener('click', (e) => { const b = e.target.closest('[data-card]'); if (!b) return; d.card = b.dataset.card === '-1' ? null : { ...cards[Number(b.dataset.card)] }; paintCards(); });
  $('#siMethod').addEventListener('click', (e) => { const b = e.target.closest('[data-m]'); if (b) { method = b.dataset.m; paint(); } });
  $('#siWho').addEventListener('click', (e) => {
    const pk = e.target.closest('[data-pick]');
    if (pk) { if (sel.has(pk.dataset.pick)) sel.delete(pk.dataset.pick); else sel.add(pk.dataset.pick); paint(); return; }
    const o = e.target.closest('[data-one]');
    if (o) { one = o.dataset.one; paint(); return; }
    const w = e.target.closest('[data-w]');
    if (w) { weights[w.dataset.w] = Math.max(0, Math.min(20, (weights[w.dataset.w] || 0) + Number(w.dataset.d))); paint(); }
  });
  $('#siWho').addEventListener('input', (e) => { const a = e.target.closest('[data-amt]'); if (a) { amounts[a.dataset.amt] = num(a.value) || 0; paint(); } });
  $('#siSave').addEventListener('click', async (e) => {
    if (!(raw() > 0)) { toast('กรุณาใส่ยอดบิล'); $('#siAmount').focus(); return; }
    const amount = inBaht();
    if (!(amount > 0)) { toast('ยังไม่ได้อัตราแลกเปลี่ยน ลองกดบันทึกอีกครั้ง'); paintFx(); return; }
    const res = splitShares(method, input(), amount, cur === 'THB' ? 0 : raw(), p.members);
    if (!res.shares.length) { toast('เลือกคนที่หารอย่างน้อย 1 คน'); return; }
    if (method === 'exact' && res.sum !== res.T) { toast('ยอดที่ระบุรวมกันยังไม่เท่ากับยอดบิล'); return; }
    e.target.disabled = true;
    try {
      await cloud.queue;
      const r = await api('PUT', `/splits/${p.id}/items/${d.id}`, {
        date: $('#siDate').value, note: $('#siNote').value.trim(), amount,
        fx: cur !== 'THB' && fxR ? fxOf(cur, raw(), fxR, fee()) : undefined, card: d.card || undefined, method, ...input(),
      });
      splitApply(r.ious, r.removed);
      const np = { ...p, items: [...p.items.filter((x) => x.id !== r.item.id), r.item] };
      splitKeep(np);
      toast(isNew ? `จดแล้ว · เพื่อนติดฉัน ${baht(r.ious.reduce((t, o) => t + o.amount, 0))}` : 'บันทึกแล้ว');
      back();
    } catch (err) { e.target.disabled = false; toast(splitErr(err)); }
  });
  if ($('#siDel')) $('#siDel').addEventListener('click', async () => {
    if (!(await glassConfirm({ title: 'ลบรายการนี้?', text: 'รายการติดเงินของเพื่อนจากรายการนี้จะถูกลบด้วย', ok: 'ลบรายการ' }))) return;
    try {
      const r = await api('DELETE', `/splits/${p.id}/items/${d.id}`);
      splitApply([], r.removed);
      splitKeep({ ...p, items: p.items.filter((x) => x.id !== d.id) });
      toast('ลบรายการแล้ว');
      back();
    } catch (err) { toast(splitErr(err)); }
  });
}

/* ---------- Move old ติดเงิน rows in ---------- */

function splitAdoptSheet(p, opts = {}) {
  const back = () => (opts.back ? opts.back() : closeSheet());
  const list = (money.ious || []).filter((o) => o.dir === 'owed' && !o.splitItemId && iouOpen(o)).sort((a, b) => a.date.localeCompare(b.date));
  const sel = new Set();
  const people = [...new Set(list.map((o) => o.person.trim()))];
  openSheet(`${splitHead('ย้ายเข้าโปรเจกต์', 'saBack')}
    <p class="hint">เลือกรายการติดเงินที่เป็นของ ${esc(p.name)} รายการจะย้ายเข้ามาเป็นค่าใช้จ่ายที่คนนั้นจ่ายทั้งหมด ยอด การคืน และใบเสร็จเหมือนเดิม คนที่ยังไม่อยู่ในโปรเจกต์จะถูกเพิ่มให้</p>
    <div id="saList"></div>
    <div class="save-bar"><button type="button" class="save-pill" id="saSave" disabled>เลือกรายการ</button></div>`);
  const paint = () => {
    $('#saList').innerHTML = list.length ? people.map((name) => `
      <div class="section-row"><span translate="no">${esc(name)}</span><button type="button" class="link-btn" data-all="${esc(name)}">เลือกทั้งหมด</button></div>
      <div class="card list-card">${list.filter((o) => o.person.trim() === name).map((o) => iouRow(o, sel)).join('')}</div>`).join('')
      : '<div class="card empty-card"><div class="e-ico">🤝</div><b>ไม่มีรายการติดเงินที่ย้ายได้</b></div>';
    const t = splitR2(list.filter((o) => sel.has(o.id)).reduce((s, o) => s + iouLeft(o), 0));
    $('#saSave').disabled = !sel.size;
    $('#saSave').textContent = sel.size ? `ย้าย ${sel.size} รายการ · ${baht(t)}` : 'เลือกรายการ';
  };
  paint();
  $('#saBack').addEventListener('click', back);
  $('#saList').addEventListener('click', (e) => {
    const a = e.target.closest('[data-all]');
    if (a) { const rows = list.filter((o) => o.person.trim() === a.dataset.all); const all = rows.every((o) => sel.has(o.id)); rows.forEach((o) => (all ? sel.delete(o.id) : sel.add(o.id))); paint(); return; }
    const r = e.target.closest('.iou-item.pickable');
    if (r) { if (sel.has(r.dataset.iou)) sel.delete(r.dataset.iou); else sel.add(r.dataset.iou); paint(); }
  });
  $('#saSave').addEventListener('click', async (e) => {
    e.target.disabled = true;
    try {
      await cloud.queue;
      const r = await api('POST', `/splits/${p.id}/adopt`, { ids: [...sel] });
      splitApply(r.ious, []);
      splitKeep(r.project);
      toast(`ย้ายเข้าโปรเจกต์แล้ว ${r.ious.length} รายการ`);
      back();
    } catch (err) { e.target.disabled = false; toast(splitErr(err)); }
  });
}
