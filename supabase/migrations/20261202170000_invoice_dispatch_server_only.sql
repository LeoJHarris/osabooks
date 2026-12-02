-- The record of invoices sent by email (invoice_dispatches) was written by a
-- function any owner or bookkeeper could call straight from the browser, with
-- any recipient, content digest and provider message id. A log meant to show
-- what was sent could be filled with sends that never happened.
--
-- It is now written only by the send-invoice function, as the service, after
-- the email has gone: with the person it checked (signed in, two-factor where
-- the books ask for it, owner/bookkeeper/accountant) as the sender. Reading it,
-- and the idempotency lookup, are unchanged.

create or replace function public.invoice_dispatch_record_as(
  p_sent_by uuid,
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
  -- send-invoice has already checked the sender's role as them (has_role,
  -- with its two-factor check); this is the same membership again, by id.
  if p_sent_by is null
     or not public.book_live(p_book)
     or not exists (
       select 1 from public.book_members m
       where m.book_id = p_book
         and m.user_id = p_sent_by
         and (m.access_until is null or m.access_until >= current_date)
         and m.role::text in ('owner', 'bookkeeper', 'accountant')
     ) then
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
    p_sent_by,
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

revoke all on function public.invoice_dispatch_record_as(uuid, uuid, text, text, text, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.invoice_dispatch_record_as(uuid, uuid, text, text, text, text, text, text, text, text) to service_role;

-- The browser-callable writer goes.
drop function if exists public.invoice_dispatch_record(uuid, text, text, text, text, text, text, text, text);
