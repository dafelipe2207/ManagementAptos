-- AI Assistant (admins only): conversations, messages and token usage.
-- The ai-assistant edge function writes with the service role; admins can read/insert their own rows.
create table if not exists public.ai_conversations (
  id uuid primary key default gen_random_uuid(),
  owner_profile_id uuid not null references public.profiles(id) on delete cascade,
  title text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists public.ai_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.ai_conversations(id) on delete cascade,
  role text not null check (role in ('user','assistant')),
  content text not null,
  tools_used text[] default '{}',
  tokens_used int default 0,
  created_at timestamptz not null default now()
);
create table if not exists public.ai_usage (
  id uuid primary key default gen_random_uuid(),
  owner_profile_id uuid references public.profiles(id) on delete cascade,
  conversation_id uuid references public.ai_conversations(id) on delete cascade,
  tokens int not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists ai_conversations_owner_idx on public.ai_conversations(owner_profile_id, updated_at desc);
create index if not exists ai_messages_conv_idx on public.ai_messages(conversation_id, created_at);
create index if not exists ai_usage_conv_idx on public.ai_usage(conversation_id);

alter table public.ai_conversations enable row level security;
alter table public.ai_messages enable row level security;
alter table public.ai_usage enable row level security;

-- "The caller's profile is an active super_admin / administrator and owns this row".
create or replace function public.ai_is_owner_admin(p_profile_id uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles p
    where p.id = p_profile_id and p.auth_user_id = auth.uid()
      and p.is_active and p.role in ('super_admin','administrator')
  );
$$;

drop policy if exists ai_conversations_select on public.ai_conversations;
create policy ai_conversations_select on public.ai_conversations for select
  using (public.ai_is_owner_admin(owner_profile_id));
drop policy if exists ai_conversations_insert on public.ai_conversations;
create policy ai_conversations_insert on public.ai_conversations for insert
  with check (public.ai_is_owner_admin(owner_profile_id));

drop policy if exists ai_messages_select on public.ai_messages;
create policy ai_messages_select on public.ai_messages for select
  using (exists (select 1 from public.ai_conversations c
                 where c.id = conversation_id and public.ai_is_owner_admin(c.owner_profile_id)));
drop policy if exists ai_messages_insert on public.ai_messages;
create policy ai_messages_insert on public.ai_messages for insert
  with check (exists (select 1 from public.ai_conversations c
                      where c.id = conversation_id and public.ai_is_owner_admin(c.owner_profile_id)));

drop policy if exists ai_usage_select on public.ai_usage;
create policy ai_usage_select on public.ai_usage for select
  using (public.ai_is_owner_admin(owner_profile_id));
drop policy if exists ai_usage_insert on public.ai_usage;
create policy ai_usage_insert on public.ai_usage for insert
  with check (public.ai_is_owner_admin(owner_profile_id));
