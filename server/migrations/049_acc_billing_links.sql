-- บิลรายเดือนถึงระบบของลูกค้า (2026-11-28, server/src/acc/billing.js). A business bills one
-- customer (contact) a fixed monthly fee; the api issues that month's invoice once, and the
-- customer's own system reads the invoices issued to it with the link's key.

create table acc_billing_links (
  id           uuid primary key default gen_random_uuid(),
  business_id  uuid not null references acc_businesses on delete cascade,
  contact_id   uuid not null references acc_contacts on delete cascade,
  key_hash     text not null unique,             -- sha256 of the cab_… key; the key itself is shown once
  key_suffix   text not null,
  plan         jsonb not null default '{}',      -- name, price, price_mode, due_days, timing, start, item_id
  enabled      boolean not null default true,    -- issue the monthly invoice (the key keeps working when off)
  user_id      uuid not null references users on delete cascade,  -- the monthly job issues as this person
  last_period  text,                             -- YYYY-MM of the last invoice issued
  last_used_at timestamptz,                      -- the customer's system last read its bills
  last_error   text,
  created_at   timestamptz not null default now()
);
create index acc_billing_links_biz on acc_billing_links (business_id);
grant select, insert, update, delete on acc_billing_links to app_user;
alter table acc_billing_links enable row level security;
create policy member on acc_billing_links for all to app_user using (acc_can(business_id)) with check (acc_can(business_id));

-- Invoices it issues: ext_source 'billing', ext_id '<link id>:<YYYY-MM>' (the unique index
-- acc_docs_ext from 034 keeps each month to one invoice).
