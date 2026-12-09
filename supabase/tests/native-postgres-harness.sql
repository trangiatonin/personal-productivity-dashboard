-- Minimal local auth + pgTAP-compatible assertions for a native PostgreSQL
-- fallback. This does not implement Supabase Auth or PostgREST.
do $$ begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'service_role') then
    create role service_role nologin bypassrls;
  end if;
end $$;

create schema if not exists auth;
create table auth.users (
  id uuid primary key,
  aud text,
  role text,
  email text unique,
  encrypted_password text not null default '',
  created_at timestamptz not null default now()
);
create or replace function auth.uid()
returns uuid
language sql
stable
set search_path = ''
as $$
  select (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid
$$;
grant usage on schema auth to authenticated, service_role;
grant execute on function auth.uid() to authenticated, service_role;

create table public.ppd_native_test_results (
  id bigint generated always as identity primary key,
  description text not null,
  passed boolean not null,
  detail text
);
grant select, insert, delete on public.ppd_native_test_results to authenticated;
grant usage, select on sequence public.ppd_native_test_results_id_seq to authenticated;

create or replace function public.plan(plan_description text)
returns text language sql as $$ select 'plan: ' || plan_description $$;

create or replace function public.ok(condition boolean, description text)
returns text language plpgsql as $$
begin
  insert into public.ppd_native_test_results(description, passed, detail)
  values (description, coalesce(condition, false), case when condition then null else 'condition was false or null' end);
  return case when condition then 'ok' else 'not ok' end || ' - ' || description;
end $$;

create or replace function public.is(actual anyelement, expected anyelement, description text)
returns text language plpgsql as $$
declare passed boolean := actual is not distinct from expected;
begin
  insert into public.ppd_native_test_results(description, passed, detail)
  values (description, passed, case when passed then null else format('actual=%s expected=%s', actual, expected) end);
  return case when passed then 'ok' else 'not ok' end || ' - ' || description;
end $$;

create or replace function public.lives_ok(statement text, description text)
returns text language plpgsql as $$
declare failure text;
begin
  begin
    execute statement;
  exception when others then
    get stacked diagnostics failure = message_text;
  end;
  insert into public.ppd_native_test_results(description, passed, detail)
  values (description, failure is null, failure);
  return case when failure is null then 'ok' else 'not ok' end || ' - ' || description;
end $$;

create or replace function public.throws_ok(statement text, expected_state text, expected_message text, description text)
returns text language plpgsql as $$
declare
  actual_state text;
  actual_message text;
  passed boolean;
begin
  begin
    execute statement;
  exception when others then
    get stacked diagnostics actual_state = returned_sqlstate, actual_message = message_text;
  end;
  passed := actual_state = expected_state
    and (expected_message is null or actual_message = expected_message);
  insert into public.ppd_native_test_results(description, passed, detail)
  values (description, passed, case when passed then null else format('actual state=%s message=%s; expected state=%s message=%s', actual_state, actual_message, expected_state, expected_message) end);
  return case when passed then 'ok' else 'not ok' end || ' - ' || description;
end $$;

create or replace function public.finish()
returns setof text language plpgsql as $$
declare failures integer; total integer;
begin
  select count(*), count(*) filter (where not passed)
    into total, failures from public.ppd_native_test_results;
  if failures > 0 then
    raise exception 'native database assertions failed: % of %', failures, total
      using detail = (select string_agg(description || ': ' || coalesce(detail, 'failed'), E'\n')
        from public.ppd_native_test_results where not passed);
  end if;
  return next format('PASS: %s native PostgreSQL assertions', total);
end $$;
