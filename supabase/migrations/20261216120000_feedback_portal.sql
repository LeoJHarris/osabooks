-- Public Feedback, Bug Reports, Roadmap & Changelog portal (/feedback/).
--
-- Publicly readable (anon + authenticated) so anyone can browse feature
-- requests, bugs, the roadmap, and shipped items. Posting, voting, and
-- commenting require a signed-in OsaBooks account (Supabase Auth), rate-limited
-- per user. Triage (status changes, GitHub issue linking, moderation) requires
-- site admin (public.site_admin_ok()).
--
-- Privacy: raw author_id UUIDs and email addresses are never returned by the
-- public read RPCs; only a short display name is shown.

create table if not exists public.feedback_posts (
  id                  uuid primary key default gen_random_uuid(),
  kind                text not null check (kind in ('feature', 'bug', 'improvement')),
  status              text not null default 'under_review'
                        check (status in ('under_review', 'planned', 'in_progress', 'shipped', 'declined')),
  title               text not null check (char_length(trim(title)) between 4 and 140),
  body                text not null default '' check (char_length(body) <= 5000),
  author_id           uuid not null references auth.users(id) on delete cascade,
  author_name         text not null default '' check (char_length(author_name) <= 80),
  app_context         text not null default '' check (char_length(app_context) <= 200),
  github_issue_number integer,
  github_issue_url    text not null default '' check (char_length(github_issue_url) <= 300),
  hidden              boolean not null default false,
  shipped_at          timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create index if not exists feedback_posts_status_idx on public.feedback_posts (status, created_at desc);
create index if not exists feedback_posts_github_idx on public.feedback_posts (github_issue_number)
  where github_issue_number is not null;

create table if not exists public.feedback_votes (
  post_id    uuid not null references public.feedback_posts(id) on delete cascade,
  user_id    uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (post_id, user_id)
);

create table if not exists public.feedback_comments (
  id          uuid primary key default gen_random_uuid(),
  post_id     uuid not null references public.feedback_posts(id) on delete cascade,
  author_id   uuid not null references auth.users(id) on delete cascade,
  author_name text not null default '' check (char_length(author_name) <= 80),
  body        text not null check (char_length(trim(body)) between 1 and 3000),
  is_official boolean not null default false,
  hidden      boolean not null default false,
  created_at  timestamptz not null default now()
);

create index if not exists feedback_comments_post_idx on public.feedback_comments (post_id, created_at asc);

-- Enable RLS and deny direct table access from anon/authenticated: every read
-- and write goes through the scoped RPCs below so emails/UUIDs never leak and
-- rate limits + admin checks are enforced in one place.
alter table public.feedback_posts enable row level security;
alter table public.feedback_votes enable row level security;
alter table public.feedback_comments enable row level security;

revoke all on public.feedback_posts from public, anon, authenticated;
revoke all on public.feedback_votes from public, anon, authenticated;
revoke all on public.feedback_comments from public, anon, authenticated;

-- Safe site-admin check that works both on hosted OsaBooks (where
-- public.site_admin_ok() exists) and on self-hosted instances without it.
create or replace function public.feedback_is_admin()
returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  ok boolean := false;
begin
  if auth.uid() is null then
    return false;
  end if;
  if to_regprocedure('public.site_admin_ok()') is not null then
    execute 'select public.site_admin_ok()' into ok;
    return coalesce(ok, false);
  end if;
  return false;
end;
$$;

revoke execute on function public.feedback_is_admin() from public;
grant execute on function public.feedback_is_admin() to anon, authenticated, service_role;

-- Safe display name fallback (never exposes full email address).
create or replace function public.feedback_clean_name(p_name text)
returns text
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  cleaned text := left(trim(coalesce(p_name, '')), 80);
  email_local text;
begin
  if cleaned <> '' and position('@' in cleaned) = 0 then
    return cleaned;
  end if;
  select split_part(coalesce(email, ''), '@', 1) into email_local
  from auth.users where id = auth.uid();
  if coalesce(email_local, '') <> '' then
    return left(email_local, 40);
  end if;
  return 'OsaBooks user';
end;
$$;

revoke execute on function public.feedback_clean_name(text) from public, anon, authenticated;

-- Publicly readable list of posts with aggregated vote & comment counts.
create or replace function public.feedback_list(
  p_kind   text default null,
  p_status text default null,
  p_search text default null
)
returns table (
  id                  uuid,
  kind                text,
  status              text,
  title               text,
  body                text,
  author_name         text,
  app_context         text,
  github_issue_number integer,
  github_issue_url    text,
  hidden              boolean,
  vote_count          bigint,
  comment_count       bigint,
  voted_by_me         boolean,
  is_mine             boolean,
  shipped_at          timestamptz,
  created_at          timestamptz,
  updated_at          timestamptz
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with caller as (
    select auth.uid() as uid, public.feedback_is_admin() as is_admin
  )
  select
    p.id,
    p.kind,
    p.status,
    p.title,
    p.body,
    p.author_name,
    p.app_context,
    p.github_issue_number,
    p.github_issue_url,
    p.hidden,
    (select count(*) from public.feedback_votes v where v.post_id = p.id) as vote_count,
    (select count(*) from public.feedback_comments c where c.post_id = p.id and (not c.hidden or caller.is_admin)) as comment_count,
    exists(select 1 from public.feedback_votes v where v.post_id = p.id and v.user_id = caller.uid) as voted_by_me,
    (caller.uid is not null and p.author_id = caller.uid) as is_mine,
    p.shipped_at,
    p.created_at,
    p.updated_at
  from public.feedback_posts p, caller
  where (not p.hidden or caller.is_admin)
    and (p_kind is null or p_kind = '' or p.kind = p_kind)
    and (p_status is null or p_status = '' or p.status = p_status)
    and (
      p_search is null or trim(p_search) = ''
      or p.title ilike '%' || trim(p_search) || '%'
      or p.body ilike '%' || trim(p_search) || '%'
    )
  order by vote_count desc, p.created_at desc
  limit 250;
$$;

revoke execute on function public.feedback_list(text, text, text) from public;
grant execute on function public.feedback_list(text, text, text) to anon, authenticated;

-- Publicly readable comments for one post.
create or replace function public.feedback_comments_for(p_post uuid)
returns table (
  id          uuid,
  author_name text,
  body        text,
  is_official boolean,
  is_mine     boolean,
  hidden      boolean,
  created_at  timestamptz
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with caller as (
    select auth.uid() as uid, public.feedback_is_admin() as is_admin
  )
  select
    c.id,
    c.author_name,
    c.body,
    c.is_official,
    (caller.uid is not null and c.author_id = caller.uid) as is_mine,
    c.hidden,
    c.created_at
  from public.feedback_comments c, caller
  where c.post_id = p_post
    and (not c.hidden or caller.is_admin)
  order by c.created_at asc
  limit 200;
$$;

revoke execute on function public.feedback_comments_for(uuid) from public;
grant execute on function public.feedback_comments_for(uuid) to anon, authenticated;

-- Create a new feedback post (authenticated only, rate-limited to 5/hour).
create or replace function public.feedback_create_post(
  p_kind        text,
  p_title       text,
  p_body        text default '',
  p_author_name text default '',
  p_app_context text default ''
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  uid uuid := auth.uid();
  recent_count integer;
  new_id uuid;
begin
  if uid is null then
    raise exception 'Sign in to post feedback.' using errcode = '42501';
  end if;

  select count(*) into recent_count
  from public.feedback_posts
  where author_id = uid
    and created_at > now() - interval '1 hour';

  if recent_count >= 5 and not public.feedback_is_admin() then
    raise exception 'Please wait a bit before posting again (limit 5 posts per hour).' using errcode = 'P0001';
  end if;

  insert into public.feedback_posts (kind, title, body, author_id, author_name, app_context)
  values (
    p_kind,
    trim(p_title),
    trim(coalesce(p_body, '')),
    uid,
    public.feedback_clean_name(p_author_name),
    left(trim(coalesce(p_app_context, '')), 200)
  )
  returning id into new_id;

  -- Author automatically upvotes their own post.
  insert into public.feedback_votes (post_id, user_id)
  values (new_id, uid)
  on conflict do nothing;

  return new_id;
end;
$$;

revoke execute on function public.feedback_create_post(text, text, text, text, text) from public, anon;
grant execute on function public.feedback_create_post(text, text, text, text, text) to authenticated;

-- Toggle upvote on a post (authenticated only).
create or replace function public.feedback_toggle_vote(p_post uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  uid uuid := auth.uid();
  already boolean;
  total bigint;
begin
  if uid is null then
    raise exception 'Sign in to vote.' using errcode = '42501';
  end if;

  if not exists (select 1 from public.feedback_posts where id = p_post and not hidden) then
    raise exception 'Post not found.' using errcode = 'P0002';
  end if;

  select exists(
    select 1 from public.feedback_votes where post_id = p_post and user_id = uid
  ) into already;

  if already then
    delete from public.feedback_votes where post_id = p_post and user_id = uid;
  else
    insert into public.feedback_votes (post_id, user_id) values (p_post, uid) on conflict do nothing;
  end if;

  select count(*) into total from public.feedback_votes where post_id = p_post;
  return jsonb_build_object('voted', not already, 'vote_count', total);
end;
$$;

revoke execute on function public.feedback_toggle_vote(uuid) from public, anon;
grant execute on function public.feedback_toggle_vote(uuid) to authenticated;

-- Add a comment on a post (authenticated only, rate-limited to 20/hour).
create or replace function public.feedback_add_comment(
  p_post        uuid,
  p_body        text,
  p_author_name text default ''
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  uid uuid := auth.uid();
  recent_count integer;
  admin_flag boolean := public.feedback_is_admin();
  new_id uuid;
begin
  if uid is null then
    raise exception 'Sign in to comment.' using errcode = '42501';
  end if;

  if not exists (select 1 from public.feedback_posts where id = p_post and (not hidden or admin_flag)) then
    raise exception 'Post not found.' using errcode = 'P0002';
  end if;

  select count(*) into recent_count
  from public.feedback_comments
  where author_id = uid
    and created_at > now() - interval '1 hour';

  if recent_count >= 20 and not admin_flag then
    raise exception 'Please wait a bit before commenting again (limit 20 comments per hour).' using errcode = 'P0001';
  end if;

  insert into public.feedback_comments (post_id, author_id, author_name, body, is_official)
  values (
    p_post,
    uid,
    public.feedback_clean_name(p_author_name),
    trim(p_body),
    admin_flag
  )
  returning id into new_id;

  return new_id;
end;
$$;

revoke execute on function public.feedback_add_comment(uuid, text, text) from public, anon;
grant execute on function public.feedback_add_comment(uuid, text, text) to authenticated;

-- Admin triage & GitHub issue linking (site admin only).
create or replace function public.feedback_admin_update(
  p_post                uuid,
  p_status              text default null,
  p_github_issue_number integer default null,
  p_github_issue_url    text default null,
  p_hidden              boolean default null
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.feedback_is_admin() then
    raise exception 'Site admin access required.' using errcode = '42501';
  end if;

  update public.feedback_posts
  set
    status = coalesce(p_status, status),
    github_issue_number = coalesce(p_github_issue_number, github_issue_number),
    github_issue_url = case
      when p_github_issue_url is not null then left(trim(p_github_issue_url), 300)
      else github_issue_url
    end,
    hidden = coalesce(p_hidden, hidden),
    shipped_at = case
      when p_status = 'shipped' and shipped_at is null then now()
      when p_status is not null and p_status <> 'shipped' then null
      else shipped_at
    end,
    updated_at = now()
  where id = p_post;

  return found;
end;
$$;

revoke execute on function public.feedback_admin_update(uuid, text, integer, text, boolean) from public, anon;
grant execute on function public.feedback_admin_update(uuid, text, integer, text, boolean) to authenticated;

-- GitHub -> Portal sync RPC (service_role only, called by GitHub Actions when
-- a linked issue is labelled or closed).
create or replace function public.feedback_github_sync_status(
  p_issue_number integer,
  p_status       text
)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  updated_count integer;
begin
  if p_status not in ('under_review', 'planned', 'in_progress', 'shipped', 'declined') then
    raise exception 'Invalid feedback status: %', p_status using errcode = '22023';
  end if;

  update public.feedback_posts
  set
    status = p_status,
    shipped_at = case
      when p_status = 'shipped' and shipped_at is null then now()
      when p_status <> 'shipped' then null
      else shipped_at
    end,
    updated_at = now()
  where github_issue_number = p_issue_number;

  get diagnostics updated_count = row_count;
  return updated_count;
end;
$$;

revoke execute on function public.feedback_github_sync_status(integer, text) from public, anon, authenticated;
grant execute on function public.feedback_github_sync_status(integer, text) to service_role;
