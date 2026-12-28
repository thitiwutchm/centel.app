-- ติดเงิน receipts (2026-12-28). In the app I attach receipts, invoices or transfer slips
-- (PDF / JPEG / PNG / HEIC) to ติดเงิน items, and can tick several of one person's items to
-- mark them paid together with one slip for all of them. A file belongs to one or more items
-- (iou_ids); the bytes sit in the bucket under <owner>/ious/files/<id>. The person's share
-- link lists each item's files and lets them download each one.
create table iou_files (
  id         uuid primary key default gen_random_uuid(),
  owner_id   uuid not null default app_uid() references users on delete cascade,
  iou_ids    uuid[] not null,
  kind       text not null default 'receipt' check (kind in ('receipt', 'slip')),
  name       text not null,
  type       text not null,
  size       integer not null,
  created_at timestamptz not null default now()
);
create index iou_files_owner on iou_files (owner_id);
create index iou_files_ious on iou_files using gin (iou_ids);

grant select, insert, update, delete on iou_files to app_user;
alter table iou_files enable row level security;
create policy owner on iou_files for all to app_user
  using (owner_id = app_uid()) with check (owner_id = app_uid());
