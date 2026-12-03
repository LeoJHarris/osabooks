-- Accounting principle P2: tighten posted.nextSeq monotonicity in lock_watch_note().
-- 1. Reject omitting or nulling nextSeq once set (prevents two-step reset to 1).
-- 2. Require new.nextSeq > every new entry's seq.
-- 3. Require distinct seq across new entries appended in the same save.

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
  actor_label text;
  stamped_entries jsonb;
begin
  if new.part::text not in ('transactions', 'decisions', 'invoices', 'posted') then return new; end if;

  old_data := case
    when tg_op = 'INSERT' then
      case when new.part::text in ('transactions', 'invoices') then '[]'::jsonb else '{}'::jsonb end
    else old.data
  end;

  if new.part::text = 'decisions' then
    decisions_now := new.data;
  else
    select data into decisions_now from public.book_parts where book_id = new.book_id and part = 'decisions';
  end if;

  dates := public.lock_watch_dates(decisions_now);

  -- Append-only immutability, server-stamped postedBy, and lock-date gate for the persisted GL.
  if new.part::text = 'posted' then
    if exists (
      select 1
      from jsonb_each(coalesce(old_data -> 'entries', '{}'::jsonb)) as o(k, v)
      where not (coalesce(new.data -> 'entries', '{}'::jsonb) ? o.k)
         or ((new.data -> 'entries' -> o.k) - 'postedBy') is distinct from (o.v - 'postedBy')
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

    -- Journal numbers only go up. Once nextSeq is numeric, it cannot be
    -- removed/nulled or lowered, every new entry must be >= old nextSeq and
    -- < new nextSeq, and new entries in the same save must have distinct seqs.
    if jsonb_typeof(old_data -> 'nextSeq') = 'number' then
      if coalesce(jsonb_typeof(new.data -> 'nextSeq'), '') <> 'number' then
        raise exception 'Journal numbers cannot be cleared.' using errcode = '42501';
      end if;
      if (new.data ->> 'nextSeq')::numeric < (old_data ->> 'nextSeq')::numeric then
        raise exception 'Journal numbers cannot go back.' using errcode = '42501';
      end if;
      if exists (
        select 1
        from jsonb_each(coalesce(new.data -> 'entries', '{}'::jsonb)) as n(k, v)
        where not (coalesce(old_data -> 'entries', '{}'::jsonb) ? n.k)
          and jsonb_typeof(n.v -> 'seq') = 'number'
          and (n.v ->> 'seq')::numeric < (old_data ->> 'nextSeq')::numeric
      ) then
        raise exception 'A new journal cannot reuse a number already handed out.' using errcode = '42501';
      end if;
    end if;

    if jsonb_typeof(new.data -> 'nextSeq') = 'number' and exists (
      select 1
      from jsonb_each(coalesce(new.data -> 'entries', '{}'::jsonb)) as n(k, v)
      where not (coalesce(old_data -> 'entries', '{}'::jsonb) ? n.k)
        and jsonb_typeof(n.v -> 'seq') = 'number'
        and (n.v ->> 'seq')::numeric >= (new.data ->> 'nextSeq')::numeric
    ) then
      raise exception 'nextSeq must advance past every new journal number.' using errcode = '42501';
    end if;

    if exists (
      select (n.v ->> 'seq')::numeric
      from jsonb_each(coalesce(new.data -> 'entries', '{}'::jsonb)) as n(k, v)
      where not (coalesce(old_data -> 'entries', '{}'::jsonb) ? n.k)
        and jsonb_typeof(n.v -> 'seq') = 'number'
      group by (n.v ->> 'seq')::numeric
      having count(*) > 1
    ) then
      raise exception 'Two new journals cannot share the same number.' using errcode = '42501';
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

    -- Preserve server-stamped postedBy on existing entries and stamp verified auth identity on new ones.
    if auth.uid() is not null and jsonb_typeof(new.data -> 'entries') = 'object' then
      select coalesce(nullif(u.email, ''), u.id::text)
      into actor_label
      from auth.users u
      where u.id = auth.uid();

      if actor_label is not null then
        select coalesce(
          jsonb_object_agg(
            n.k,
            case
              when coalesce(old_data -> 'entries', '{}'::jsonb) ? n.k then
                old_data -> 'entries' -> n.k
              when coalesce(n.v ->> 'postedBy', '') = 'migration' then
                jsonb_set(n.v, '{postedBy}', to_jsonb('migration:' || actor_label), true)
              else
                jsonb_set(n.v, '{postedBy}', to_jsonb(actor_label), true)
            end
          ),
          '{}'::jsonb
        )
        into stamped_entries
        from jsonb_each(new.data -> 'entries') as n(k, v);

        new.data := jsonb_set(new.data, '{entries}', stamped_entries, true);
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
