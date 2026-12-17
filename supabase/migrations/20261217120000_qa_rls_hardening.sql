-- QA sweep hardening:
-- 1. Enforce `book_live()` on all `shared_invoices` RPCs so deleted books cannot
--    create, list, revoke, or serve online invoice links.
-- 2. Include `'accountant'` in `employee_portal_invite`, `employee_portal_revoke`,
--    and `employee_leave_request_decide` to match the role list advertised in the
--    UI and error messages (`owner`, `accountant`, `bookkeeper`).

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
  if not public.has_role(p_book_id, array['owner', 'accountant', 'bookkeeper']::public.book_role[])
     or not public.book_live(p_book_id) then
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
    and public.book_live(p_book_id)
  order by s.updated_at desc;
$$;

revoke execute on function public.list_shared_invoices(uuid) from public, anon;
grant execute on function public.list_shared_invoices(uuid) to authenticated;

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
  if not public.has_role(p_book_id, array['owner', 'accountant', 'bookkeeper']::public.book_role[])
     or not public.book_live(p_book_id) then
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

  select s.id, s.snapshot, s.pay_url, s.status_label, s.updated_at, s.first_viewed_at, s.view_count
  into rec
  from public.shared_invoices s
  join public.books b on b.id = s.book_id and b.deleted_at is null
  where s.token_hash = hashed
    and s.revoked_at is null
    and s.expires_at > now()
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

-- Allow accountants (in addition to owners and bookkeepers) to manage employee
-- portal invites and leave request decisions, matching the UI and error text.

create or replace function public.employee_portal_invite(
  p_book uuid,
  p_employee_id text,
  p_email text
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  clean_emp text := trim(coalesce(p_employee_id, ''));
  clean_email text := trim(coalesce(p_email, ''));
  existing public.employee_portal_access;
  created_id uuid;
  live_count integer;
begin
  if not public.has_role(p_book, array['owner', 'accountant', 'bookkeeper']::public.book_role[])
     or not public.book_live(p_book) then
    raise exception 'Only an owner, accountant or bookkeeper can invite employees to the payroll portal.'
      using errcode = '42501';
  end if;
  if clean_emp = '' or length(clean_emp) > 120 then
    raise exception 'Invalid employee id.' using errcode = '22023';
  end if;
  if clean_email = '' or length(clean_email) > 320 or position('@' in clean_email) = 0
     or clean_email ~ E'[\\r\\n]' then
    raise exception 'Enter a valid email address.' using errcode = 'PT400';
  end if;

  if not exists (
    select 1
    from public.book_parts p,
         jsonb_array_elements(case when jsonb_typeof(p.data -> 'employees') = 'array' then p.data -> 'employees' else '[]'::jsonb end) e
    where p.book_id = p_book
      and p.part = 'payroll'
      and e ->> 'id' = clean_emp
  ) then
    raise exception 'That employee is not on the payroll of these books.' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtext('portal-invite:' || p_book::text));

  select * into existing
  from public.employee_portal_access
  where book_id = p_book and employee_id = clean_emp and state <> 'revoked'
  for update;

  if existing.id is not null then
    if lower(existing.email) = lower(clean_email) and existing.state = 'invited' then
      update public.employee_portal_access
      set email = clean_email, invited_by = auth.uid(), invited_at = now()
      where id = existing.id;
      return existing.id;
    end if;
    if lower(existing.email) = lower(clean_email) and existing.state = 'active' then
      return existing.id;
    end if;
    update public.employee_portal_access
    set state = 'revoked', revoked_at = now(), user_id = null
    where id = existing.id;
  end if;

  select count(*) into live_count
  from public.employee_portal_access
  where book_id = p_book and state <> 'revoked';
  if live_count >= 100 then
    raise exception 'These books already have 100 employees invited to the portal.' using errcode = 'PT429';
  end if;

  insert into public.employee_portal_access (book_id, employee_id, email, invited_by)
  values (p_book, clean_emp, clean_email, auth.uid())
  returning id into created_id;

  return created_id;
end;
$$;

revoke execute on function public.employee_portal_invite(uuid, text, text) from public, anon;
grant execute on function public.employee_portal_invite(uuid, text, text) to authenticated;

create or replace function public.employee_portal_revoke(
  p_book uuid,
  p_employee_id text
)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.has_role(p_book, array['owner', 'accountant', 'bookkeeper']::public.book_role[])
     or not public.book_live(p_book) then
    raise exception 'Only an owner, accountant or bookkeeper can revoke employee portal access.'
      using errcode = '42501';
  end if;

  update public.employee_portal_access
  set state = 'revoked', revoked_at = now(), user_id = null
  where book_id = p_book
    and employee_id = trim(coalesce(p_employee_id, ''))
    and state <> 'revoked';

  return case when found then 'revoked' else 'none' end;
end;
$$;

revoke execute on function public.employee_portal_revoke(uuid, text) from public, anon;
grant execute on function public.employee_portal_revoke(uuid, text) to authenticated;

create or replace function public.employee_leave_request_decide(
  p_request_id uuid,
  p_status text,
  p_note text default ''
)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  req public.employee_leave_requests;
begin
  if p_status not in ('approved', 'declined') then
    raise exception 'Decision must be approved or declined.' using errcode = '22023';
  end if;

  select * into req
  from public.employee_leave_requests
  where id = p_request_id
  for update;

  if req.id is null then
    return 'not found';
  end if;

  if not public.has_role(req.book_id, array['owner', 'accountant', 'bookkeeper']::public.book_role[])
     or not public.book_live(req.book_id) then
    raise exception 'Only an owner, accountant or bookkeeper can decide leave requests.'
      using errcode = '42501';
  end if;

  if req.status <> 'pending' then
    return req.status;
  end if;

  update public.employee_leave_requests
  set status = p_status,
      decision_note = left(trim(coalesce(p_note, '')), 500),
      decided_by = auth.uid(),
      decided_at = now()
  where id = req.id;

  return p_status;
end;
$$;

revoke execute on function public.employee_leave_request_decide(uuid, text, text) from public, anon;
grant execute on function public.employee_leave_request_decide(uuid, text, text) to authenticated;
