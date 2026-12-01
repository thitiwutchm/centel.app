-- สลิปที่ลูกค้าส่งมาชำระใบแจ้งหนี้ (2026-12-01): each transfer slip a customer sent for an invoice,
-- from the public document link or a connected system (CapCourt venue back office), with what
-- Slip2Go found and the verdict: [{ at, key, name, via, status, reason, message, transRef, amount,
-- date, receiver, bank, receipt }]. An approved slip issues the receipt (RE) by itself; the slip
-- file also goes into the receipt's pay.slips.
alter table acc_docs add column if not exists slip_checks jsonb not null default '[]';
