-- ติดเงิน share links (2026-12-14): a page a person who owes me can open without signing in
-- (centel.app/iou/<slug>-<token>) that lists what they still owe me and when to pay it.
--
-- ious.card: the credit card I paid with for them, copied onto the row so the public page
-- can say when the card's statement is cut and when its bill is due:
--   { name, cutDay (1-31), dueDay? (1-31), billId? }
--
-- iou_shares: one link per person (matched on lower(trim(person))). Only the token opens
-- the page; slug is a friendly word in front of it and is never looked up. A new token
-- makes the old link stop at once; deleting the row turns the link off.
alter table ious add column card jsonb;

create table iou_shares (
  id         uuid primary key default gen_random_uuid(),
  owner_id   uuid not null default app_uid() references users on delete cascade,
  person_key text not null,
  person     text not null,
  slug       text,
  token      text not null unique,
  promptpay  text,
  views      integer not null default 0,
  viewed_at  timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id, person_key)
);

grant select, insert, update, delete on iou_shares to app_user;
alter table iou_shares enable row level security;
create policy owner on iou_shares for all to app_user
  using (owner_id = app_uid()) with check (owner_id = app_uid());
