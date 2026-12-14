-- Lock search_path on remaining public helper functions (Supabase Security Advisor)
-- and retain pg_read_all_data on books_backup (required by Supabase managed Postgres
-- for pg_dump --schema=auth --schema=storage, which are owned by supabase_auth_admin
-- and supabase_storage_admin).

alter function public.my_email() set search_path = public, pg_temp;
alter function public.ai_limits() set search_path = public, pg_temp;
alter function public.lock_dates_of(jsonb) set search_path = public, pg_temp;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'books_backup') then
    grant pg_read_all_data to books_backup;
  end if;
end $$;
