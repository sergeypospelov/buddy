create table public.profiles (
  owner uuid primary key default auth.uid() references auth.users on delete cascade,
  settings jsonb not null
);
create table public.chats (
  owner uuid default auth.uid() references auth.users on delete cascade,
  id uuid not null,
  created_at timestamptz not null default now(),
  messages jsonb not null,
  review jsonb,
  primary key (owner,id)
);
alter table public.profiles enable row level security;
alter table public.chats enable row level security;
revoke all on public.profiles, public.chats from anon, public;
grant select,insert,update,delete on public.profiles, public.chats to authenticated;
create policy own_profile on public.profiles for all to authenticated
  using (owner = auth.uid()) with check (owner = auth.uid());
create policy own_chats on public.chats for all to authenticated
  using (owner = auth.uid()) with check (owner = auth.uid());

insert into storage.buckets (id, name, public, file_size_limit)
values ('recordings', 'recordings', false, 5242880);
create policy own_recordings on storage.objects for all to authenticated
  using (bucket_id = 'recordings' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'recordings' and (storage.foldername(name))[1] = auth.uid()::text);

-- security_invoker keeps the caller's row-level policies in force.
create view public.error_rates with (security_invoker = true) as
with reviewed as (
  select messages, review from public.chats where review is not null
), totals as (
  select count(*) as words
  from reviewed r, jsonb_array_elements(r.messages) m,
       lateral regexp_matches(m->>'text', '[a-zA-Z0-9]+([''’][a-zA-Z0-9]+)*', 'g') w
  where m->>'role' = 'user'
), errors as (
  select e->>'category' as category,
         r.messages->((e->>'turn')::integer * 2)->>'text' as example
  from reviewed r, jsonb_array_elements(r.review->'errors') e
)
select category, count(*) as occurrences,
       100.0 * count(*) / greatest(1, (select words from totals)) as frequency,
       jsonb_agg(example) as examples
from errors group by category;
revoke all on public.error_rates from anon, public;
grant select on public.error_rates to authenticated;
