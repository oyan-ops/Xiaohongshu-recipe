-- Keepalive：让 GitHub Actions 每天真正写一次数据库，避免免费版因无活动被暂停
-- 表开启 RLS 且不加任何 policy，anon 只能通过下面的函数写入

create table if not exists keepalive (
  id int primary key default 1 check (id = 1),
  pinged_at timestamptz not null default now(),
  ping_count bigint not null default 0
);

alter table keepalive enable row level security;

create or replace function keepalive_ping()
returns timestamptz
language sql
security definer
set search_path = public
as $$
  insert into keepalive (id, pinged_at, ping_count)
  values (1, now(), 1)
  on conflict (id) do update
    set pinged_at = now(), ping_count = keepalive.ping_count + 1
  returning pinged_at;
$$;

revoke all on function keepalive_ping() from public;
grant execute on function keepalive_ping() to anon, authenticated;
