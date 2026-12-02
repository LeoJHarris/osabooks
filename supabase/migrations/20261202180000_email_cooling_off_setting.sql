-- Site-wide toggleable settings, starting with the 24-hour cooling-off wait
-- before brand-new books can send emails (reminders / invoices).
--
-- Default if unset is true; seeded to false here as requested so new books can
-- email right away until an admin turns the 24-hour wait back on from /admin/.

create table if not exists public.site_settings (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users (id) on delete set null
);

alter table public.site_settings enable row level security;
revoke all on public.site_settings from public, anon, authenticated;

insert into public.site_settings (key, value)
values ('email_new_book_wait', 'false'::jsonb)
on conflict (key) do nothing;

create or replace function public.reminder_email_take(book uuid, who text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  b public.books;
  owner_email text;
  to_address integer;
  from_books integer;
  from_owner integer;
  wait_enabled boolean;
begin
  select * into b from public.books where id = book and deleted_at is null;
  if not found then
    return jsonb_build_object('ok', false, 'why', 'no-books');
  end if;

  select coalesce((s.value)::boolean, true)
  into wait_enabled
  from public.site_settings s
  where s.key = 'email_new_book_wait';

  if coalesce(wait_enabled, true) and b.created_at > now() - interval '1 day' then
    return jsonb_build_object('ok', false, 'why', 'too-new');
  end if;

  perform pg_advisory_xact_lock(hashtext('reminder-email:' || b.created_by::text));

  select count(*) into to_address from public.reminder_emails
  where book_id = book and lower(email) = lower(trim(who)) and sent_at > now() - interval '1 day';
  if to_address >= 3 then
    return jsonb_build_object('ok', false, 'why', 'address-limit');
  end if;

  select count(*) into from_books from public.reminder_emails
  where book_id = book and sent_at > now() - interval '1 day';
  if from_books >= 50 then
    return jsonb_build_object('ok', false, 'why', 'books-limit');
  end if;

  select count(*) into from_owner from public.reminder_emails
  where owner_id = b.created_by and sent_at > now() - interval '1 day';
  if from_owner >= 100 then
    return jsonb_build_object('ok', false, 'why', 'account-limit', 'sent_today', from_owner);
  end if;

  select email into owner_email from auth.users where id = b.created_by;

  insert into public.reminder_emails (book_id, owner_id, email)
  values (book, b.created_by, trim(who));

  return jsonb_build_object(
    'ok', true,
    'books', b.name,
    'owner_id', b.created_by,
    'owner_email', coalesce(owner_email, ''),
    'sent_today', from_owner + 1
  );
end;
$$;

revoke all on function public.reminder_email_take(uuid, text) from public, anon, authenticated;
grant execute on function public.reminder_email_take(uuid, text) to service_role;
