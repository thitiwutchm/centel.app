-- ติดเงิน in another currency (2026-12-28). A slip in yuan, yen etc. switched to ติดเงิน is saved
-- in baht like a converted transaction (migration 030): amount is THB, and fx = { cur, amt, rate,
-- date, src, fee? } keeps what the slip said and the rate used. Null for baht entries.
alter table ious add column if not exists fx jsonb;
