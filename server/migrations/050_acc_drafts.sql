-- แบบร่างเอกสาร (2026-11-29): a document an AI app (Claude / ChatGPT, through acc/mcp.js) has
-- written down but not issued. A draft has no running number and posts nothing to the books;
-- it waits in the app until someone opens it, checks it and saves it as a real document
-- (POST /docs with draft_id), or deletes it. The bill picture / PDF the AI was given is kept
-- in the receipts bucket (attachment, acc/<business>/…) and moves onto the document.
create table if not exists acc_drafts (
  id          uuid primary key default gen_random_uuid(),
  business_id uuid not null references acc_businesses on delete cascade,
  type        text not null check (type in ('QT', 'IV', 'RE', 'EX')),
  body        jsonb not null,                    -- what POST /docs takes
  summary     jsonb not null default '{}',       -- contact name, date, totals, for the list
  attachment  text,
  status      text not null default 'open' check (status in ('open', 'issued', 'discarded')),
  doc_id      uuid references acc_docs on delete set null,
  created_by  uuid references users on delete set null,
  created_via text,                              -- the AI app's name; null = made in the app
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists acc_drafts_biz on acc_drafts (business_id, status, created_at desc);
grant select, insert, update, delete on acc_drafts to app_user;
alter table acc_drafts enable row level security;
create policy member on acc_drafts for all to app_user using (acc_can(business_id)) with check (acc_can(business_id));
