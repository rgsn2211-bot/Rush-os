-- Minimal Supabase-compatible shim for a plain Postgres cluster.
-- Supabase's hosted Postgres ships these roles, schemas and helper functions;
-- a bare server does not, so the repo's migrations cannot apply without them.
-- This is a DEVELOPMENT aid only. It is not a substitute for the real stack:
-- there is no PostgREST (so no 1,000-row API cap), no Auth, and no JWT, so RLS
-- is exercised only as far as auth.uid() can be faked with a session setting.

create extension if not exists "pgcrypto";

create schema if not exists auth;
create schema if not exists extensions;

do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'supabase_auth_admin') then
    create role supabase_auth_admin;
  end if;
end $$;

-- public.profiles references auth.users(id).
create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  email text,
  raw_user_meta_data jsonb default '{}'::jsonb,
  created_at timestamptz default now()
);

-- The RLS policies call these.
create or replace function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;

create or replace function auth.role() returns text language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'authenticated')
$$;

grant usage on schema auth to authenticated, anon, service_role;

-- Supabase grants table access to these roles by default, so RLS (not a missing
-- GRANT) is what decides access. Without this, every policy test fails with
-- "permission denied" and proves nothing.
grant usage on schema public to authenticated, anon, service_role;
alter default privileges in schema public
  grant all on tables to authenticated, anon, service_role;
alter default privileges in schema public
  grant all on sequences to authenticated, anon, service_role;

-- Functions too, and for the same reason. Verified against the hosted project:
-- pg_default_acl carries
--   `postgres=X/postgres, anon=X/postgres, authenticated=X/postgres,
--    service_role=X/postgres`
-- for functions in `public`, set by both `postgres` and `supabase_admin`. So on
-- Supabase every function created in `public` is handed an EXPLICIT grant to
-- these three roles at creation time, and `REVOKE EXECUTE ... FROM PUBLIC` —
-- the idiom several migrations use to mark a helper internal — removes only the
-- implicit PUBLIC grant and leaves those explicit ones standing.
--
-- Without this line the dev cluster gives the OPPOSITE answer to production: a
-- revoked helper ends up callable by nobody but `postgres`, and since the
-- atomic appliers (apply_count_approval, apply_count_edit,
-- update_purchase_with_effects, approve_daily_closing, ...) are caller-rights
-- rather than SECURITY DEFINER, Postgres checks EXECUTE on each nested call
-- against the CALLER and they fail here with "permission denied for function"
-- while working in production. That cost real debugging time; do not remove it.
alter default privileges in schema public
  grant execute on functions to authenticated, anon, service_role;
