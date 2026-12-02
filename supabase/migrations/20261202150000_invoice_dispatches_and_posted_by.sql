-- ISO/IEC 15944-1:2025 P0 governance & auditability hardening:
-- 1. Append-only `public.invoice_dispatches` audit log + idempotency guard for `send-invoice`
--    (non-repudiation of despatch, server timestamp, verified auth.uid(), SHA-256 content digest).
-- 2. Server-stamp `postedBy` on newly appended `posted.entries` in `public.lock_watch_note()`
--    using verified `auth.users.email` (or `auth.uid()`), while keeping existing entries and
--    their original `postedBy` strictly immutable without breaking in-session subsequent saves.

create table if not exists public.invoice_dispatches (
  id uuid primary key default gen_random_uuid(),
  book_id uuid not null references public.books(id) on delete cascade,
  idempotency_key text,
  sent_by uuid not null,
  sent_at timestamptz not null default now(),
  document_key text not null default '',
  recipient text not null,
  subject text not null,
  filename text not null,
  content_sha256 text not null,
  provider text not null,
  provider_message_id text
);

create unique index if not exists invoice_dispatches_book_idempotency_uidx
  on public.invoice_dispatches (book_id, idempotency_key)
  where idempotency_key is not null;

create index if not exists invoice_dispatches_book_sent_at_idx
  on public.invoice_dispatches (book_id, sent_at desc);

alter table public.invoice_dispatches enable row level security;
revoke all on public.invoice_dispatches from public, anon, authenticated;
grant select on public.invoice_dispatches to authenticated;

-- Book members may read dispatch history; writes occur only through the append-only RPC below.
drop policy if exists invoice_dispatches_select on public.invoice_dispatches;
create policy invoice_dispatches_select on public.invoice_dispatches
  for select
  to authenticated
  using (
    public.is_member(book_id) and public.book_live(book_id)
  );

create or replace function public.invoice_dispatch_find(
  p_book uuid,
  p_idempotency_key text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  found_row jsonb;
begin
  if auth.uid() is null
     or not public.has_role(p_book, array['owner', 'bookkeeper']::public.book_role[])
     or not public.book_live(p_book) then
    raise exception 'Permission denied.' using errcode = '42501';
  end if;
  if p_idempotency_key is null or p_idempotency_key = '' then
    return null;
  end if;
  select jsonb_build_object(
    'id', d.id,
    'sent_at', d.sent_at,
    'recipient', d.recipient,
    'filename', d.filename,
    'content_sha256', d.content_sha256,
    'provider_message_id', d.provider_message_id
  )
  into found_row
  from public.invoice_dispatches d
  where d.book_id = p_book
    and d.idempotency_key = p_idempotency_key
  limit 1;
  return found_row;
end;
$$;

revoke all on function public.invoice_dispatch_find(uuid, text) from public, anon;
grant execute on function public.invoice_dispatch_find(uuid, text) to authenticated;

create or replace function public.invoice_dispatch_record(
  p_book uuid,
  p_idempotency_key text,
  p_document_key text,
  p_recipient text,
  p_subject text,
  p_filename text,
  p_content_sha256 text,
  p_provider text,
  p_provider_message_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  rec record;
begin
  if auth.uid() is null
     or not public.has_role(p_book, array['owner', 'bookkeeper']::public.book_role[])
     or not public.book_live(p_book) then
    raise exception 'Permission denied.' using errcode = '42501';
  end if;
  insert into public.invoice_dispatches (
    book_id,
    idempotency_key,
    sent_by,
    document_key,
    recipient,
    subject,
    filename,
    content_sha256,
    provider,
    provider_message_id
  )
  values (
    p_book,
    nullif(p_idempotency_key, ''),
    auth.uid(),
    coalesce(p_document_key, ''),
    p_recipient,
    p_subject,
    p_filename,
    p_content_sha256,
    p_provider,
    p_provider_message_id
  )
  returning id, sent_at into rec;
  return jsonb_build_object('id', rec.id, 'sent_at', rec.sent_at);
end;
$$;

revoke all on function public.invoice_dispatch_record(uuid, text, text, text, text, text, text, text, text) from public, anon;
grant execute on function public.invoice_dispatch_record(uuid, text, text, text, text, text, text, text, text) to authenticated;

-- Update lock_watch_note() so newly appended posted.entries carry a server-verified postedBy
-- from auth.users (when auth.uid() is present) while preserving existing entries byte-for-byte.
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
