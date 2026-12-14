-- 快捷指令用的个人令牌：每个用户最多一个，重置即覆盖旧值
-- 表开启 RLS 且不加任何 policy，只有后端的 service role 能访问

create table if not exists api_tokens (
  user_id uuid primary key references auth.users (id) on delete cascade,
  token text unique not null,
  created_at timestamptz not null default now()
);

alter table api_tokens enable row level security;
