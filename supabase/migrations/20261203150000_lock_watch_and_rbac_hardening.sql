-- Accounting Principles P6 & P12 hardening:
-- 1. Tighten lock_watch_changes() so server-side lock enforcement matches client lock.ts:
--    - Block unconfirming a locked bank line (confirmed: true -> false/removed).
--    - Block changing transfers on a locked bank line.
--    - Block setting or changing claimIn into a locked GST period even on a post-lock bank line.
-- 2. Restrict ai_state() to writers (owner, bookkeeper, accountant) so readonly members
--    cannot read masked AI API key prefixes/suffixes or AI config.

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
    with all_tx as (
      select t ->> 'id' as id, t ->> 'date' as d from jsonb_array_elements(coalesce(txns, '[]')) t
    ),
    dated as (
      select id, d from all_tx where d <= upto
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
    unconfirmed as (
      select 'unconfirmed' as kind, dated.id as k, dated.d as d
      from dated
      where coalesce(old_data #>> array['overrides', dated.id, 'confirmed'], 'false') = 'true'
        and coalesce(new_data #>> array['overrides', dated.id, 'confirmed'], 'false') <> 'true'
    ),
    late_claim as (
      select 'late GST claim' as kind, all_tx.id as k,
             coalesce(new_data #>> array['overrides', all_tx.id, 'claimIn'], old_data #>> array['overrides', all_tx.id, 'claimIn'], all_tx.d) as d
      from all_tx
      where gst_lock is not null
        and all_tx.d > upto
        and (
          (old_data #>> array['overrides', all_tx.id, 'claimIn'] is not null and old_data #>> array['overrides', all_tx.id, 'claimIn'] <= gst_lock)
          or (new_data #>> array['overrides', all_tx.id, 'claimIn'] is not null and new_data #>> array['overrides', all_tx.id, 'claimIn'] <= gst_lock)
        )
        and jsonb_build_object(
          'treatment', old_data #> array['overrides', all_tx.id, 'treatment'],
          'side', old_data #> array['overrides', all_tx.id, 'side'],
          'claimIn', old_data #> array['overrides', all_tx.id, 'claimIn']
        ) is distinct from jsonb_build_object(
          'treatment', new_data #> array['overrides', all_tx.id, 'treatment'],
          'side', new_data #> array['overrides', all_tx.id, 'side'],
          'claimIn', new_data #> array['overrides', all_tx.id, 'claimIn']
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
    transferred as (
      select 'transfer' as kind, dated.id as k, dated.d as d from dated
      where dated.d <= upto
        and (old_data #> array['transfers', dated.id]) is distinct from (new_data #> array['transfers', dated.id])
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
      select * from coding
      union all select * from unconfirmed
      union all select * from late_claim
      union all select * from split
      union all select * from matched
      union all select * from transferred
      union all select * from journals
      limit 50
    ) x;
  end if;
  return found;
end;
$$;

revoke all on function public.lock_watch_changes(text, jsonb, jsonb, text, text, jsonb) from public, anon, authenticated;

-- Restrict ai_state() to writers (owner, bookkeeper, accountant) — excludes readonly.
create or replace function public.ai_state(book uuid)
returns table (
  configured boolean,
  key text,
  model text,
  models jsonb,
  used_today integer,
  demo_used integer,
  batch integer,
  per_person integer,
  own_batch integer
)
language plpgsql
security definer
set search_path = public, vault, pg_temp
as $$
declare
  limits record;
  who uuid := auth.uid();
begin
  if not public.has_role(book, array['owner', 'bookkeeper']::public.book_role[]) or not public.book_live(book) then
    raise exception 'not your books' using errcode = 'PT403';
  end if;
  select * into limits from public.ai_limits();

  return query
  select
    s.book is not null,
    case
      when s.book is null then ''
      else left(v.decrypted_secret, 6) || '…' || right(v.decrypted_secret, 4)
    end,
    coalesce(s.model, 'gemini-3.6-flash'),
    coalesce(s.models, '[]'::jsonb),
    coalesce((select u.used from public.ai_usage u
              where u.person = who and u.day = (now() at time zone 'utc')::date), 0),
    coalesce((select sum(u.demo_used)::integer from public.ai_usage u
              where u.person = who), 0),
    limits.batch,
    limits.per_person,
    limits.own_batch
  from (select ai_state.book as book) probe
  left join public.ai_secrets s on s.book = probe.book
  left join vault.decrypted_secrets v on v.id = s.key_secret;
end;
$$;
