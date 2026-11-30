-- What needs attention in each set of books online, as the app found it.
--
-- The app works the list out from the books themselves (book-problems.ts in
-- core): postings to a code the chart does not hold, accounts with no type a
-- report can place, tax codes nothing reads, journals that do not balance.
-- Each is a fault somewhere -- in an import, a fallback, the app itself -- and
-- is noted here so the people who keep the app hear of it, not only the
-- person whose books it reached.
--
-- Kept: the kind, the code, the account names and codes involved, which parts
-- of the app posted it, how many lines or accounts, and the dates. Not kept:
-- amounts, narrations, contacts, descriptions. One row per book and problem,
-- updated as the list changes; a problem no longer found is marked resolved,
-- not deleted, so it can be seen that it happened.
--
-- Written only through book_problems_note, by a member of the books. Read by
-- the members of the books, and by the daily summary (service role).

create table if not exists public.book_problems (
  book_id uuid not null references public.books (id) on delete cascade,
  key text not null check (length(key) between 1 and 240),
  kind text not null check (kind in ('missing-account', 'unknown-type', 'no-type', 'unread-tax-code', 'unbalanced-journal')),
  code text not null default '' check (length(code) <= 200),
  name text not null default '' check (length(name) <= 200),
  sources text[] not null default '{}',
  count integer not null default 0 check (count >= 0),
  accounts text[] not null default '{}',
  from_date date,
  to_date date,
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  resolved_at timestamptz,
  primary key (book_id, key)
);

create index if not exists book_problems_open on public.book_problems (first_seen desc) where resolved_at is null;

alter table public.book_problems enable row level security;
revoke all on public.book_problems from public, anon, authenticated;

-- The members of the books may see what is noted against them.
drop policy if exists book_problems_read on public.book_problems;
create policy book_problems_read on public.book_problems
  for select to authenticated
  using (public.has_role(book_id, array['owner', 'bookkeeper', 'accountant', 'readonly']::public.book_role[]));
grant select on public.book_problems to authenticated;

-- The app's list for one set of books, replacing what was noted before: new
-- problems added, those still there touched, those gone marked resolved.
-- Returns how many are open, so the app can tell the call went through.
create or replace function public.book_problems_note(book uuid, problems jsonb)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  one jsonb;
  keys text[] := '{}';
  open_count integer;
begin
  -- Those who keep the books. A read-only member's list is not taken: it
  -- could otherwise mark every open problem resolved.
  if not public.has_role(book, array['owner', 'bookkeeper', 'accountant']::public.book_role[]) then
    raise exception 'not one who keeps these books' using errcode = '42501';
  end if;
  if problems is null or jsonb_typeof(problems) <> 'array' then
    raise exception 'problems must be a list' using errcode = '22023';
  end if;
  if jsonb_array_length(problems) > 100 then
    raise exception 'at most 100 problems' using errcode = '22023';
  end if;

  for one in select value from jsonb_array_elements(problems) loop
    if jsonb_typeof(one) <> 'object' or coalesce(one->>'key', '') = '' then
      continue;
    end if;
    if (one->>'kind') not in ('missing-account', 'unknown-type', 'no-type', 'unread-tax-code', 'unbalanced-journal') then
      continue;
    end if;
    keys := keys || left(one->>'key', 240);
    insert into public.book_problems as p (book_id, key, kind, code, name, sources, count, accounts, from_date, to_date)
    values (
      book,
      left(one->>'key', 240),
      one->>'kind',
      left(coalesce(one->>'code', ''), 200),
      left(coalesce(one->>'name', ''), 200),
      coalesce(
        (select array_agg(left(s, 40)) from (
          select jsonb_array_elements_text(case when jsonb_typeof(one->'sources') = 'array' then one->'sources' else '[]'::jsonb end) as s
          limit 20) x),
        '{}'),
      case when (one->>'count') ~ '^\d{1,9}$' then (one->>'count')::integer else 0 end,
      coalesce(
        (select array_agg(left(a, 200)) from (
          select jsonb_array_elements_text(case when jsonb_typeof(one->'accounts') = 'array' then one->'accounts' else '[]'::jsonb end) as a
          limit 10) x),
        '{}'),
      case when (one->>'from') ~ '^\d{4}-\d{2}-\d{2}$' then (one->>'from')::date end,
      case when (one->>'to') ~ '^\d{4}-\d{2}-\d{2}$' then (one->>'to')::date end
    )
    on conflict (book_id, key) do update set
      kind = excluded.kind,
      code = excluded.code,
      name = excluded.name,
      sources = excluded.sources,
      count = excluded.count,
      accounts = excluded.accounts,
      from_date = excluded.from_date,
      to_date = excluded.to_date,
      last_seen = now(),
      -- Back again after it was put right: a new occurrence, seen as new.
      first_seen = case when p.resolved_at is not null then now() else p.first_seen end,
      resolved_at = null;
  end loop;

  update public.book_problems
     set resolved_at = now()
   where book_id = book and resolved_at is null and not (key = any (keys));

  select count(*) into open_count from public.book_problems where book_id = book and resolved_at is null;
  return open_count;
end;
$$;

revoke execute on function public.book_problems_note(uuid, jsonb) from public, anon;
grant execute on function public.book_problems_note(uuid, jsonb) to authenticated;

-- For the daily summary: every open problem, and those first seen since the
-- time given, with the books' names. Service role only.
create or replace function public.book_problems_digest(since timestamptz)
returns table (
  book_id uuid, book_name text, key text, kind text, code text, name text, sources text[], count integer,
  accounts text[], from_date date, to_date date, first_seen timestamptz, is_new boolean
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select p.book_id, b.name, p.key, p.kind, p.code, p.name, p.sources, p.count,
         p.accounts, p.from_date, p.to_date, p.first_seen, p.first_seen >= since
    from public.book_problems p
    join public.books b on b.id = p.book_id
   where p.resolved_at is null and b.deleted_at is null
   order by (p.first_seen >= since) desc, p.kind, b.name, p.key;
$$;

revoke execute on function public.book_problems_digest(timestamptz) from public, anon, authenticated;
grant execute on function public.book_problems_digest(timestamptz) to service_role;

-- Each morning, shortly after the nightly run: the summary, by email, when
-- anything is new. 18:00 UTC is 7am in a New Zealand summer.
create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule(jobid) from cron.job where jobname = 'nzosa-problems-alert';

select cron.schedule(
  'nzosa-problems-alert',
  '0 18 * * *',
  $$
  select net.http_post(
    url := 'https://ronancqtbbqmsiatxmfn.supabase.co/functions/v1/problems-alert',
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'x-nightly-key', (select decrypted_secret from vault.decrypted_secrets where name = 'nightly-key')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
  $$
);
