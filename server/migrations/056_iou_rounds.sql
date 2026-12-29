-- ติดเงิน collection rounds (2026-12-29). On a person's link I can close a round (ปิดรอบเรียกเก็บ):
-- the items they still owe me that are not in a round yet become one statement with a running
-- number per person (รอบ 1, 2, 3 …), a reference like NAN-03, a pay-by date and a short note.
-- Each round has its own page under the person's link (/iou/<slug>-<token>/r/<no>) that does
-- not change, so they can keep it for their own bookkeeping.
--
-- items is a copy of each item as it was when the round was closed
--   [{ id, date, note, kind, amount, left, fx?, card? }]
-- so the statement keeps its figures; whether each item is paid is read live from ious.
-- An item sits in at most one round (ious.round_id). Voiding a round frees its items for the
-- next one; its number is not used again.
create table iou_rounds (
  id         uuid primary key default gen_random_uuid(),
  owner_id   uuid not null default app_uid() references users on delete cascade,
  person_key text not null,
  person     text not null,
  no         integer not null check (no > 0),
  ref        text not null,
  due        date,
  note       text,
  items      jsonb not null default '[]',
  total      numeric(14,2) not null default 0,
  status     text not null default 'open' check (status in ('open', 'void')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id, person_key, no)
);

grant select, insert, update, delete on iou_rounds to app_user;
alter table iou_rounds enable row level security;
create policy owner on iou_rounds for all to app_user
  using (owner_id = app_uid()) with check (owner_id = app_uid());

alter table ious add column if not exists round_id uuid references iou_rounds on delete set null;
create index if not exists ious_round on ious (round_id) where round_id is not null;
