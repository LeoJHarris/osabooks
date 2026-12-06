-- Stripe accounts as accounts in the books, filled from Stripe itself.
--
-- A business may have more than one Stripe account: one made by Xero for
-- invoice payments, another behind a web shop. Each is connected with a key
-- made in that Stripe account (a restricted key with read access to the
-- balance is enough), kept in Supabase Vault as the Wise and bank feed tokens
-- are. `stripe_feeds` holds only the id of the secret. Every function that can
-- see a key is executable by the service role alone, which only the edge
-- function has.
--
-- Separate from `stripe_accounts`, the one key per set of books that makes
-- payment links: reading an account's history and taking payments are
-- different permissions, and often different accounts.

create table if not exists public.stripe_feeds (
  id uuid primary key default gen_random_uuid(),
  book_id uuid not null references public.books (id) on delete cascade,
  key_secret uuid not null,
  -- Stripe's own id for the account (acct_...), so the same account is never connected twice.
  stripe_account text not null,
  -- What Stripe calls the account, for saying which one it is.
  account_name text not null default '',
  -- The account's currency: the only one its lines are brought in in.
  currency text not null default '',
  -- The day to bring lines in from, where one was chosen; else the books' start.
  from_date date,
  last_fetch timestamptz,
  connected_at timestamptz not null default now(),
  unique (book_id, stripe_account)
);

alter table public.stripe_feeds enable row level security;
revoke all on public.stripe_feeds from anon, authenticated;

/** Connect a Stripe account to a set of books, or give an account already connected a new key. */
create or replace function public.stripe_feed_store(book uuid, key text, account text, name text, money text)
returns uuid
language plpgsql
security definer
set search_path = public, vault, pg_temp
as $$
declare
  held public.stripe_feeds%rowtype;
begin
  select * into held from public.stripe_feeds where book_id = book and stripe_account = account;
  if held.id is null then
    insert into public.stripe_feeds (book_id, key_secret, stripe_account, account_name, currency)
    values (
      book,
      vault.create_secret(key, 'stripe-feed-' || book::text || '-' || account, 'Stripe API key, to read the balance'),
      account,
      coalesce(name, ''),
      upper(coalesce(money, ''))
    )
    returning * into held;
  else
    perform vault.update_secret(held.key_secret, key);
    update public.stripe_feeds
    set account_name = coalesce(name, ''), currency = upper(coalesce(money, '')), connected_at = now()
    where id = held.id;
  end if;
  return held.id;
end;
$$;

/** The accounts connected, with only the ends of each key, for the page. */
create or replace function public.stripe_feed_list(book uuid)
returns table (
  id uuid,
  stripe_account text,
  account_name text,
  currency text,
  from_date date,
  last_fetch timestamptz,
  key_hint text
)
language sql
stable
security definer
set search_path = public, vault, pg_temp
as $$
  select f.id, f.stripe_account, f.account_name, f.currency, f.from_date, f.last_fetch,
         left(s.decrypted_secret, 8) || '…' || right(s.decrypted_secret, 4)
  from public.stripe_feeds f
  join vault.decrypted_secrets s on s.id = f.key_secret
  where f.book_id = book
  order by f.connected_at;
$$;

/** One account's key. Nothing that is not the edge function may call this. */
create or replace function public.stripe_feed_secret(book uuid, feed uuid)
returns table (key text, stripe_account text, account_name text, currency text, from_date date)
language sql
stable
security definer
set search_path = public, vault, pg_temp
as $$
  select s.decrypted_secret, f.stripe_account, f.account_name, f.currency, f.from_date
  from public.stripe_feeds f
  join vault.decrypted_secrets s on s.id = f.key_secret
  where f.book_id = book and f.id = feed;
$$;

/** The day to bring lines in from; null for the books' start. */
create or replace function public.stripe_feed_set(book uuid, feed uuid, from_day date)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  update public.stripe_feeds set from_date = from_day where book_id = book and id = feed;
$$;

/** When lines were last fetched. */
create or replace function public.stripe_feed_touch(book uuid, feed uuid)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  update public.stripe_feeds set last_fetch = now() where book_id = book and id = feed;
$$;

/** Disconnect one account: the row goes, and so does the secret behind it. */
create or replace function public.stripe_feed_forget(book uuid, feed uuid)
returns void
language plpgsql
security definer
set search_path = public, vault, pg_temp
as $$
declare
  held public.stripe_feeds%rowtype;
begin
  select * into held from public.stripe_feeds where book_id = book and id = feed;
  if held.id is null then return; end if;
  delete from public.stripe_feeds where id = held.id;
  delete from vault.secrets where id = held.key_secret;
end;
$$;

revoke execute on function public.stripe_feed_store(uuid, text, text, text, text) from public, anon, authenticated;
revoke execute on function public.stripe_feed_list(uuid) from public, anon, authenticated;
revoke execute on function public.stripe_feed_secret(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.stripe_feed_set(uuid, uuid, date) from public, anon, authenticated;
revoke execute on function public.stripe_feed_touch(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.stripe_feed_forget(uuid, uuid) from public, anon, authenticated;
grant execute on function public.stripe_feed_store(uuid, text, text, text, text) to service_role;
grant execute on function public.stripe_feed_list(uuid) to service_role;
grant execute on function public.stripe_feed_secret(uuid, uuid) to service_role;
grant execute on function public.stripe_feed_set(uuid, uuid, date) to service_role;
grant execute on function public.stripe_feed_touch(uuid, uuid) to service_role;
grant execute on function public.stripe_feed_forget(uuid, uuid) to service_role;

-- A set of books deleted takes its Stripe feed keys with it, as it does its other secrets.
create or replace function public.forget_book_secrets()
returns trigger
language plpgsql
security definer
set search_path = public, vault, pg_temp
as $$
begin
  delete from vault.secrets where id in (
    select app_token_secret from public.bank_feeds where book_id = old.id
    union all
    select user_token_secret from public.bank_feeds where book_id = old.id
    union all
    select key_secret from public.ai_secrets where book = old.id
    union all
    select token_secret from public.wise_feeds where book_id = old.id
    union all
    select key_secret from public.stripe_accounts where book_id = old.id
    union all
    select key_secret from public.stripe_feeds where book_id = old.id
  );
  return old;
end;
$$;

revoke execute on function public.forget_book_secrets() from public, anon, authenticated;
