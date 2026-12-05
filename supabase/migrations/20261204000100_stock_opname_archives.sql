create table if not exists public.stock_opname_archives (
  id text primary key check (length(id) between 1 and 200),
  workspace_name text not null default '',
  finished_at timestamptz not null,
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  created_at timestamptz not null default statement_timestamp()
);

create index if not exists stock_opname_archives_finished_at_idx
  on public.stock_opname_archives (finished_at desc);

alter table public.stock_opname_archives enable row level security;
revoke all on public.stock_opname_archives from public, anon, authenticated;
grant all on public.stock_opname_archives to service_role;

insert into storage.buckets (id, name, public, file_size_limit)
values ('stock-opname-archives', 'stock-opname-archives', false, 52428800)
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit;
