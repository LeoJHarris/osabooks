-- Shareable online invoices (/invoice/#<token>).
--
-- Security & privacy:
-- - Only explicitly shared invoices are stored here as a frozen, structured JSON
--   snapshot (`snapshot jsonb`). Public callers NEVER get access to `book_parts`
--   or any other ledger data.
-- - The 256-bit random token is generated server-side with `gen_random_bytes(32)`,
--   passed in the URL `#fragment` (kept out of server logs & Referer headers),
--   and stored as a SHA-256 hex digest (`token_hash`) so even a DB read cannot
--   enumerate live share URLs.
-- - Book owners / accountants / bookkeepers can create, refresh, list, and
--   revoke links for their book via scoped RPCs (`has_role`).
-- - Public viewers (`anon` / `authenticated`) can fetch ONE non-revoked,
--   non-expired snapshot by presenting the exact token via `get_shared_invoice`,
--   which also records `first_viewed_at`, `last_viewed_at`, and `view_count`.

create table if not exists public.shared_invoices (
  id              uuid primary key default gen_random_uuid(),
  book_id         uuid not null references public.books(id) on delete cascade,
  invoice_key     text not null check (char_length(trim(invoice_key)) between 1 and 160),
  token_hash      text not null unique,
  snapshot        jsonb not null,
  pay_url         text not null default '' check (char_length(pay_url) <= 500),
  status_label    text not null default 'Awaiting payment' check (char_length(status_label) <= 60),
  created_by      uuid not null references auth.users(id) on delete cascade,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  expires_at      timestamptz not null default (now() + interval '180 days'),
  revoked_at      timestamptz,
  first_viewed_at timestamptz,
  last_viewed_at  timestamptz,
  view_count      integer not null default 0
);

create unique index if not exists shared_invoices_active_book_key_idx
  on public.shared_invoices (book_id, invoice_key)
  where revoked_at is null;

create index if not exists shared_invoices_book_idx
  on public.shared_invoices (book_id, updated_at desc);

alter table public.shared_invoices enable row level security;
revoke all on public.shared_invoices from public, anon, authenticated;

-- Create or refresh an online invoice link for a book member with write rights.
-- Returns the raw one-time-displayed token (or null if refreshed — caller keeps
-- or re-issues token cleanly). When creating a new share, returns `token`; when
-- refreshing an existing active share, updates the snapshot & status without
-- breaking the existing customer link unless `p_rotate = true`.
create or replace function public.share_invoice(
  p_book_id      uuid,
  p_invoice_key  text,
  p_snapshot     jsonb,
  p_pay_url      text default '',
  p_status_label text default 'Awaiting payment',
  p_rotate       boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  uid uuid := auth.uid();
  raw_token text;
  hashed text;
  existing_id uuid;
begin
  if uid is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;
  if not public.has_role(p_book_id, array['owner', 'accountant', 'bookkeeper']::public.book_role[]) then
    raise exception 'You do not have permission to share invoices from these books.' using errcode = '42501';
  end if;
  if octet_length(p_snapshot::text) > 131072 then
    raise exception 'Invoice snapshot is too large.' using errcode = '22001';
  end if;

  select id into existing_id
  from public.shared_invoices
  where book_id = p_book_id
    and invoice_key = trim(p_invoice_key)
    and revoked_at is null
  limit 1;

  if existing_id is not null and not coalesce(p_rotate, false) then
    update public.shared_invoices
    set
      snapshot = p_snapshot,
      pay_url = left(trim(coalesce(p_pay_url, '')), 500),
      status_label = left(trim(coalesce(p_status_label, 'Awaiting payment')), 60),
      expires_at = greatest(expires_at, now() + interval '180 days'),
      updated_at = now()
    where id = existing_id;

    return jsonb_build_object('id', existing_id, 'refreshed', true);
  end if;

  if existing_id is not null and coalesce(p_rotate, false) then
    update public.shared_invoices
    set revoked_at = now(), updated_at = now()
    where id = existing_id;
  end if;

  raw_token := encode(gen_random_bytes(32), 'hex');
  hashed := encode(digest(convert_to(raw_token, 'utf8'), 'sha256'), 'hex');

  insert into public.shared_invoices (
    book_id, invoice_key, token_hash, snapshot, pay_url, status_label, created_by
  )
  values (
    p_book_id,
    trim(p_invoice_key),
    hashed,
    p_snapshot,
    left(trim(coalesce(p_pay_url, '')), 500),
    left(trim(coalesce(p_status_label, 'Awaiting payment')), 60),
    uid
  )
  returning id into existing_id;

  return jsonb_build_object('id', existing_id, 'token', raw_token, 'refreshed', false);
end;
$$;

revoke execute on function public.share_invoice(uuid, text, jsonb, text, text, boolean) from public, anon;
grant execute on function public.share_invoice(uuid, text, jsonb, text, text, boolean) to authenticated;

-- List active shared invoice metadata (view status, counts, dates) for a book.
create or replace function public.list_shared_invoices(p_book_id uuid)
returns table (
  id              uuid,
  invoice_key     text,
  status_label    text,
  created_at      timestamptz,
  updated_at      timestamptz,
  expires_at      timestamptz,
  first_viewed_at timestamptz,
  last_viewed_at  timestamptz,
  view_count      integer
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select
    s.id,
    s.invoice_key,
    s.status_label,
    s.created_at,
    s.updated_at,
    s.expires_at,
    s.first_viewed_at,
    s.last_viewed_at,
    s.view_count
  from public.shared_invoices s
  where s.book_id = p_book_id
    and s.revoked_at is null
    and public.is_member(p_book_id)
  order by s.updated_at desc;
$$;

revoke execute on function public.list_shared_invoices(uuid) from public, anon;
grant execute on function public.list_shared_invoices(uuid) to authenticated;

-- Revoke an active online invoice link.
create or replace function public.revoke_shared_invoice(
  p_book_id     uuid,
  p_invoice_key text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null then
    raise exception 'Sign in first.' using errcode = '42501';
  end if;
  if not public.has_role(p_book_id, array['owner', 'accountant', 'bookkeeper']::public.book_role[]) then
    raise exception 'You do not have permission to revoke invoice links.' using errcode = '42501';
  end if;

  update public.shared_invoices
  set revoked_at = now(), updated_at = now()
  where book_id = p_book_id
    and invoice_key = trim(p_invoice_key)
    and revoked_at is null;

  return found;
end;
$$;

revoke execute on function public.revoke_shared_invoice(uuid, text) from public, anon;
grant execute on function public.revoke_shared_invoice(uuid, text) to authenticated;

-- Public customer view: looks up one non-revoked, non-expired invoice by raw
-- token (hashed server-side), records view timestamp & count, and returns only
-- the frozen snapshot.
create or replace function public.get_shared_invoice(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  cleaned text := lower(trim(coalesce(p_token, '')));
  hashed text;
  rec record;
begin
  if cleaned !~ '^[0-9a-f]{64}$' then
    return null;
  end if;
  hashed := encode(digest(convert_to(cleaned, 'utf8'), 'sha256'), 'hex');

  select id, snapshot, pay_url, status_label, updated_at, first_viewed_at, view_count
  into rec
  from public.shared_invoices
  where token_hash = hashed
    and revoked_at is null
    and expires_at > now()
  limit 1;

  if not found then
    return null;
  end if;

  update public.shared_invoices
  set
    first_viewed_at = coalesce(first_viewed_at, now()),
    last_viewed_at = now(),
    view_count = view_count + 1
  where id = rec.id;

  return jsonb_build_object(
    'snapshot', rec.snapshot,
    'payUrl', rec.pay_url,
    'statusLabel', rec.status_label,
    'updatedAt', rec.updated_at
  );
end;
$$;

revoke execute on function public.get_shared_invoice(text) from public;
grant execute on function public.get_shared_invoice(text) to anon, authenticated;
