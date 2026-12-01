-- Option 2 (PR 0 + PR 1):
-- 1. Add the append-only persisted General Ledger part ('posted') to public.book_part.
-- 2. Enforce byte-for-byte immutability on posted.entries and posted.reversals, plus
--    year/GST lock-date gating on newly committed posted entries.
-- 3. Close two PR 0 server-side lock gaps:
--    - Check GST lock as well as year lock on invoiceMatches in lock_watch_changes.
--    - Do not skip lock_watch_changes when lockDates changes in the same decisions save
--      (validate edits against the effective lock dates instead).

alter type public.book_part add value if not exists 'posted';

create or replace function public.lock_watch_changes(
  the_part text, old_data jsonb, new_data jsonb, year_lock text, gst_lock text, txns jsonb
)
returns jsonb
language plpgsql
stable
set search_path = public, pg_temp
as $$
declare
  upto text := greatest(coalesce(year_lock, ''), coalesce(gst_lock, ''));
  found jsonb := '[]'::jsonb;
begin
  if upto = '' then return found; end if;

  if the_part = 'transactions' then
    select coalesce(jsonb_agg(jsonb_build_object('kind', 'bank line', 'key', k, 'date', d)), '[]'::jsonb) into found
    from (
      select coalesce(o.id, n.id) as k, coalesce(o.d, n.d) as d
      from (select t ->> 'id' as id, t ->> 'date' as d, t - 'extras' as v from jsonb_array_elements(coalesce(old_data, '[]')) t where t ->> 'date' <= upto) o
      full join (select t ->> 'id' as id, t ->> 'date' as d, t - 'extras' as v from jsonb_array_elements(coalesce(new_data, '[]')) t where t ->> 'date' <= upto) n
        on o.id = n.id
      where o.v is distinct from n.v
      limit 50
    ) x;

  elsif the_part = 'invoices' then
    select coalesce(jsonb_agg(jsonb_build_object('kind', 'invoice', 'key', k, 'date', d)), '[]'::jsonb) into found
    from (
      select coalesce(o.num, n.num) as k, coalesce(o.d, n.d) as d
      from (
        select
          coalesce(t ->> 'kind', '') || ':' || coalesce(t ->> 'number', '') as doc_key,
          t ->> 'number' as num,
          t ->> 'issued' as d,
          public.lock_watch_doc(t) as v
        from jsonb_array_elements(coalesce(old_data, '[]')) t
        where t ->> 'issued' <= upto
      ) o
      full join (
        select
          coalesce(t ->> 'kind', '') || ':' || coalesce(t ->> 'number', '') as doc_key,
          t ->> 'number' as num,
          t ->> 'issued' as d,
          public.lock_watch_doc(t) as v
        from jsonb_array_elements(coalesce(new_data, '[]')) t
        where t ->> 'issued' <= upto
      ) n
        on o.doc_key = n.doc_key
      where o.v is distinct from n.v
      limit 50
    ) x;

  elsif the_part = 'decisions' then
    with dated as (
      select t ->> 'id' as id, t ->> 'date' as d from jsonb_array_elements(coalesce(txns, '[]')) t where t ->> 'date' <= upto
    ),
    coding as (
      select 'coding' as kind, dated.id as k, dated.d as d
      from dated
      where (
        case when year_lock is not null and dated.d <= year_lock
          then jsonb_build_object('code', old_data #> array['overrides', dated.id, 'code'], 'treatment', old_data #> array['overrides', dated.id, 'treatment'], 'side', old_data #> array['overrides', dated.id, 'side'], 'claimIn', old_data #> array['overrides', dated.id, 'claimIn'])
          else jsonb_build_object('treatment', old_data #> array['overrides', dated.id, 'treatment'], 'side', old_data #> array['overrides', dated.id, 'side'], 'claimIn', old_data #> array['overrides', dated.id, 'claimIn'])
        end
      ) is distinct from (
        case when year_lock is not null and dated.d <= year_lock
          then jsonb_build_object('code', new_data #> array['overrides', dated.id, 'code'], 'treatment', new_data #> array['overrides', dated.id, 'treatment'], 'side', new_data #> array['overrides', dated.id, 'side'], 'claimIn', new_data #> array['overrides', dated.id, 'claimIn'])
          else jsonb_build_object('treatment', new_data #> array['overrides', dated.id, 'treatment'], 'side', new_data #> array['overrides', dated.id, 'side'], 'claimIn', new_data #> array['overrides', dated.id, 'claimIn'])
        end
      )
    ),
    split as (
      select 'split' as kind, dated.id as k, dated.d as d from dated
      where dated.d <= upto
        and (old_data #> array['splits', dated.id]) is distinct from (new_data #> array['splits', dated.id])
    ),
    matched as (
      select 'invoice match' as kind, dated.id as k, dated.d as d from dated
      where dated.d <= upto
        and (old_data #> array['invoiceMatches', dated.id]) is distinct from (new_data #> array['invoiceMatches', dated.id])
    ),
    journals as (
      select 'manual journal' as kind, coalesce(o.id, n.id) as k, coalesce(o.d, n.d) as d
      from (select j ->> 'id' as id, j ->> 'date' as d, jsonb_build_object('date', j -> 'date', 'lines', j -> 'lines', 'deleted', j -> 'deleted') as v from jsonb_array_elements(coalesce(old_data -> 'manualJournals', '[]')) j where j ->> 'date' <= upto) o
      full join (select j ->> 'id' as id, j ->> 'date' as d, jsonb_build_object('date', j -> 'date', 'lines', j -> 'lines', 'deleted', j -> 'deleted') as v from jsonb_array_elements(coalesce(new_data -> 'manualJournals', '[]')) j where j ->> 'date' <= upto) n
        on o.id = n.id
      where o.v is distinct from n.v
    )
    select coalesce(jsonb_agg(jsonb_build_object('kind', kind, 'key', k, 'date', d)), '[]'::jsonb) into found
    from (
      select * from coding union all select * from split union all select * from matched union all select * from journals
      limit 50
    ) x;
  end if;
  return found;
end;
$$;

revoke all on function public.lock_watch_changes(text, jsonb, jsonb, text, text, jsonb) from public, anon, authenticated;

create or replace function public.lock_watch_note()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  decisions_now jsonb;
  dates record;
  txns jsonb;
  old_data jsonb;
  changed jsonb;
begin
  if new.part::text not in ('transactions', 'decisions', 'invoices', 'posted') then return new; end if;

  old_data := case
    when tg_op = 'INSERT' then
      case when new.part::text = 'transactions' then '[]'::jsonb else '{}'::jsonb end
    else old.data
  end;

  if new.part::text = 'decisions' then
    -- Evaluate against the locks being saved so moving a lock forward cannot
    -- smuggle a locked-period edit in the same payload, while moving a lock
    -- backward (which changes no figures) remains allowed.
    decisions_now := new.data;
  else
    select data into decisions_now from public.book_parts where book_id = new.book_id and part = 'decisions';
  end if;

  dates := public.lock_watch_dates(decisions_now);

  -- Append-only immutability and lock-date gate for the persisted General Ledger.
  if new.part::text = 'posted' then
    if exists (
      select 1
      from jsonb_each(coalesce(old_data -> 'entries', '{}'::jsonb)) as o(k, v)
      where not (coalesce(new.data -> 'entries', '{}'::jsonb) ? o.k)
         or (new.data -> 'entries' -> o.k) is distinct from o.v
    ) then
      raise exception 'Posted ledger entries are immutable; append a reversal instead.' using errcode = '42501';
    end if;

    if exists (
      select 1
      from jsonb_each(coalesce(old_data -> 'reversals', '{}'::jsonb)) as o(k, v)
      where not (coalesce(new.data -> 'reversals', '{}'::jsonb) ? o.k)
         or (new.data -> 'reversals' -> o.k) is distinct from o.v
    ) then
      raise exception 'Ledger reversals cannot be removed or altered.' using errcode = '42501';
    end if;

    if dates.year_lock is not null or dates.gst_lock is not null then
      if exists (
        select 1
        from jsonb_each(coalesce(new.data -> 'entries', '{}'::jsonb)) as n(k, v)
        where not (coalesce(old_data -> 'entries', '{}'::jsonb) ? n.k)
          and (
            (dates.year_lock is not null and (n.v ->> 'date') <= dates.year_lock::text)
            or (
              dates.gst_lock is not null
              and coalesce(n.v ->> 'claimIn', n.v ->> 'date') <= dates.gst_lock::text
              and exists (
                select 1
                from jsonb_array_elements(coalesce(n.v -> 'lines', '[]'::jsonb)) as l
                where coalesce(l ->> 'taxType', 'NONE') <> 'NONE'
              )
            )
          )
      ) then
        raise exception 'That period is locked; move the lock date first.' using errcode = '42501';
      end if;
    end if;

    return new;
  end if;

  if dates.year_lock is null and dates.gst_lock is null then return new; end if;

  if new.part::text = 'transactions' then
    txns := old_data;
  else
    select data into txns from public.book_parts where book_id = new.book_id and part = 'transactions';
  end if;

  changed := public.lock_watch_changes(new.part::text, old_data, new.data, dates.year_lock, dates.gst_lock, txns);
  if jsonb_array_length(changed) > 0 then
    raise exception 'That period is locked; move the lock date first.' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function public.lock_watch_note() from public, anon, authenticated;
