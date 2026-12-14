-- Require 14-day recency on employee_portal_access invitations in limit_accounts()
-- so stale portal invitations cannot bypass the account ceiling indefinitely (P-02).

create or replace function public.limit_accounts()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  addr text := lower(coalesce(new.email, ''));
begin
  if addr <> '' and (
    exists (
      select 1 from public.employee_portal_access a
      join public.books b on b.id = a.book_id and b.deleted_at is null
      where a.state = 'invited'
        and lower(a.email) = addr
        and a.invited_at >= now() - interval '14 days'
    )
    or exists (
      select 1 from public.book_invitations i
      join public.books b on b.id = i.book_id and b.deleted_at is null
      where i.state = 'pending'
        and lower(i.email) = addr
        and i.created_at >= now() - interval '14 days'
    )
  ) then
    return new;
  end if;

  if (select count(*) from auth.users) >= 15 then
    raise exception 'Online accounts are limited at this stage. Please contact nzosa@proton.me.'
      using errcode = 'PT429';
  end if;
  return new;
end;
$$;

revoke all on function public.limit_accounts() from public, anon, authenticated;
