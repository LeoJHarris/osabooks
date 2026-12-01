-- book_problems_note let read-only members in.
--
-- It asked has_role for owner, bookkeeper and accountant together, which
-- has_role (20261008090000_roles) takes as "any member" -- read-only members
-- included -- so a read-only member could send an empty list and mark every
-- open problem resolved, or send made-up ones to the morning summary. Asked
-- now for owner and bookkeeper, which has_role widens to the accountant: those
-- who keep the books, and nobody who only looks at them.
--
-- The function is otherwise as 20261130120000_book_problems made it.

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
  -- could otherwise mark every open problem resolved. Owner and bookkeeper,
  -- which has_role widens to the accountant -- not all three named together,
  -- which has_role takes to mean any member, read-only ones too.
  if not public.has_role(book, array['owner', 'bookkeeper']::public.book_role[]) then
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
