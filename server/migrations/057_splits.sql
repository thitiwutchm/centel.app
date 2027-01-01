-- Split บิล (2027-01-01): a named project (a trip, a party) with members. Each cost is put in
-- once and divided between the members who shared it. I am the only one who pays in this
-- version: each other member's part of a cost becomes one ติดเงิน row (dir 'owed', kind
-- 'advance') linked back by ious.split_item_id, so their link, rounds, ติ๊กจ่าย and receipts keep
-- working as before. My own part is only shown (ส่วนของฉัน), never owed.
--
-- split_members: everyone in the project, me included (is_me). member_id is the person's ID in
-- this project, shown on their page and used as the transfer reference ("CN69-NAN"). token
-- opens their page, centel.app/split/<member_id>-<token>, without signing in; the ID in front is
-- cosmetic and never looked up. A new token stops the old link at once. I have no token.
--
-- split_items: one cost. amount is baht (fx says what the slip said, like ious.fx). method and
-- input are what I chose in the form; shares is the result, one entry per member with a part:
--   [{ member: <split_members.id>, amount: <baht>, fx?: <amount in the slip's currency> }]
create table split_projects (
  id         uuid primary key,
  owner_id   uuid not null default app_uid() references users on delete cascade,
  name       text not null,
  icon       text,
  code       text not null,
  start_date date,
  end_date   date,
  status     text not null default 'open' check (status in ('open', 'done')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table split_members (
  id         uuid primary key default gen_random_uuid(),
  owner_id   uuid not null default app_uid() references users on delete cascade,
  project_id uuid not null references split_projects on delete cascade,
  person     text not null,
  member_id  text not null,
  is_me      boolean not null default false,
  token      text unique,
  views      integer not null default 0,
  viewed_at  timestamptz,
  created_at timestamptz not null default now(),
  unique (project_id, member_id)
);
create index split_members_project on split_members (project_id);

create table split_items (
  id         uuid primary key,
  owner_id   uuid not null default app_uid() references users on delete cascade,
  project_id uuid not null references split_projects on delete cascade,
  date       date not null,
  note       text,
  amount     numeric(14,2) not null check (amount > 0),
  fx         jsonb,
  card       jsonb,
  method     text not null default 'equal' check (method in ('equal', 'ratio', 'exact', 'one')),
  input      jsonb not null default '{}',
  shares     jsonb not null default '[]',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index split_items_project on split_items (project_id, date);

grant select, insert, update, delete on split_projects, split_members, split_items to app_user;
alter table split_projects enable row level security;
alter table split_members enable row level security;
alter table split_items enable row level security;
create policy owner on split_projects for all to app_user using (owner_id = app_uid()) with check (owner_id = app_uid());
create policy owner on split_members for all to app_user using (owner_id = app_uid()) with check (owner_id = app_uid());
create policy owner on split_items for all to app_user using (owner_id = app_uid()) with check (owner_id = app_uid());

-- Deleting a project leaves its ติดเงิน rows as ordinary ones (deleting one cost deletes its rows).
alter table ious add column if not exists split_item_id uuid references split_items on delete set null;
create index if not exists ious_split_item on ious (split_item_id) where split_item_id is not null;
