-- Confirming a bank line dated in a year under the year lock posts to that
-- year, so it is refused as unconfirming one already is. Found by exploratory
-- testing (F13): a confirm sent straight to the store, with no journal, left a
-- locked line "confirmed" and silently gone from the locked figures. The same
-- rule is in packages/core/src/lock-watch.ts for books kept in a folder.
--
-- Only the year lock: under the GST lock alone a confirm can be right (an
-- unregistered entity's line, an exempt one), and lock_watch_note already
-- refuses any taxed posted entry dated in it.

create or replace function public.lock_watch_confirms(
  old_data jsonb, new_data jsonb, year_lock text, txns jsonb
)
returns jsonb
language sql
stable
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object('kind', 'confirmed', 'key', t ->> 'id', 'date', t ->> 'date')), '[]'::jsonb)
  from jsonb_array_elements(coalesce(txns, '[]'::jsonb)) t
  where year_lock is not null
    and t ->> 'date' <= year_lock
    and coalesce(old_data #>> array['overrides', t ->> 'id', 'confirmed'], 'false') <> 'true'
    and coalesce(new_data #>> array['overrides', t ->> 'id', 'confirmed'], 'false') = 'true';
$$;
revoke all on function public.lock_watch_confirms(jsonb, jsonb, text, jsonb) from public, anon, authenticated;

create or replace function public.lock_watch_confirm_note()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  dates record;
  txns jsonb;
begin
  if new.part::text <> 'decisions' then return new; end if;
  dates := public.lock_watch_dates(new.data);
  if dates.year_lock is null then return new; end if;
  select data into txns from public.book_parts where book_id = new.book_id and part = 'transactions';
  if jsonb_array_length(public.lock_watch_confirms(
    case when tg_op = 'INSERT' then '{}'::jsonb else old.data end, new.data, dates.year_lock, txns
  )) > 0 then
    raise exception 'That period is locked; move the lock date first.' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke all on function public.lock_watch_confirm_note() from public, anon, authenticated;

drop trigger if exists lock_watch_confirm on public.book_parts;
create trigger lock_watch_confirm
  before insert or update of data on public.book_parts
  for each row execute function public.lock_watch_confirm_note();
