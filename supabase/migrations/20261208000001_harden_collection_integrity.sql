-- Corrective migration for databases that may already have applied the
-- original collection migration. Keep that migration immutable.

-- PostgreSQL row triggers run before RLS WITH CHECK. Check the caller's own
-- identity first, then use an invoker query so RLS cannot expose another
-- user's target through either the result or the error.
create or replace function private.check_note_link_target()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  target_found boolean := false;
begin
  if new.linked_entity_type is null then
    return new;
  end if;

  if auth.uid() is not null and new.user_id is distinct from auth.uid() then
    raise exception 'Linked entity is unavailable' using errcode = '23503';
  end if;

  -- All note operations and target deletes acquire the same advisory lock
  -- before touching target rows, preventing lock-order inversion.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      pg_catalog.jsonb_build_array(
        new.user_id::text, new.linked_entity_type,
        new.linked_entity_id, new.linked_entity_id_is_number
      )::text,
      45102
    )
  );

  if new.linked_entity_type = 'tasks' then
    perform 1 from public.tasks t
    where t.user_id = new.user_id and t.id = new.linked_entity_id
      and t.id_is_number = new.linked_entity_id_is_number
    for key share;
    target_found := found;
  elsif new.linked_entity_type = 'goals' then
    perform 1 from public.goals g
    where g.user_id = new.user_id and g.id = new.linked_entity_id
      and g.id_is_number = new.linked_entity_id_is_number
    for key share;
    target_found := found;
  elsif new.linked_entity_type = 'projects' then
    perform 1 from public.projects p
    where p.user_id = new.user_id and p.id = new.linked_entity_id
      and p.id_is_number = new.linked_entity_id_is_number
    for key share;
    target_found := found;
  else
    raise exception 'Linked entity is unavailable' using errcode = '23503';
  end if;

  if not target_found then
    raise exception 'Linked entity is unavailable' using errcode = '23503';
  end if;

  return new;
end;
$$;

create or replace function private.restrict_delete_when_note_linked()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      pg_catalog.jsonb_build_array(old.user_id::text, tg_argv[0], old.id, old.id_is_number)::text,
      45102
    )
  );
  if exists (
    select 1 from public.notes n
    where n.user_id = old.user_id
      and n.linked_entity_type = tg_argv[0]
      and n.linked_entity_id = old.id
      and n.linked_entity_id_is_number = old.id_is_number
  ) then
    raise exception 'Cannot delete entity referenced by a note' using errcode = '23503';
  end if;
  return old;
end;
$$;

-- Match JavaScript Number.prototype.toString() for finite numeric IDs. Both
-- PostgreSQL and JavaScript emit shortest round-trip digits; this normalizes
-- PostgreSQL's exponent thresholds (-4/15) to JavaScript's (-6/21).
create or replace function private.is_canonical_js_number_id(value text)
returns boolean
language plpgsql
immutable
strict
set search_path = ''
set extra_float_digits = 3
as $$
declare
  rendered text;
  mantissa text;
  sign_part text := '';
  digits text;
  decimal_position integer;
  first_nonzero integer;
  significant_exponent integer;
  exponent_part integer := 0;
  dot_position integer;
  canonical text;
begin
  if value !~ '^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$' then
    return false;
  end if;

  rendered := (value::double precision)::text;
  if rendered in ('Infinity', '-Infinity', 'NaN') then
    return false;
  end if;
  if rendered in ('0', '-0') then
    return value = '0';
  end if;

  if left(rendered, 1) = '-' then
    sign_part := '-';
    rendered := substring(rendered from 2);
  end if;
  if position('e' in rendered) > 0 then
    mantissa := split_part(rendered, 'e', 1);
    exponent_part := split_part(rendered, 'e', 2)::integer;
  else
    mantissa := rendered;
  end if;

  dot_position := position('.' in mantissa);
  if dot_position = 0 then
    decimal_position := length(mantissa) + exponent_part;
    digits := mantissa;
  else
    decimal_position := dot_position - 1 + exponent_part;
    digits := replace(mantissa, '.', '');
  end if;

  first_nonzero := length(digits) - length(ltrim(digits, '0')) + 1;
  if first_nonzero > length(digits) then
    return value = '0';
  end if;
  decimal_position := decimal_position - first_nonzero + 1;
  digits := substring(digits from first_nonzero);
  digits := rtrim(digits, '0');
  significant_exponent := decimal_position - 1;

  if significant_exponent >= -6 and significant_exponent < 21 then
    if decimal_position <= 0 then
      canonical := '0.' || repeat('0', -decimal_position) || digits;
    elsif decimal_position >= length(digits) then
      canonical := digits || repeat('0', decimal_position - length(digits));
    else
      canonical := substring(digits from 1 for decimal_position) || '.'
        || substring(digits from decimal_position + 1);
    end if;
  else
    canonical := left(digits, 1);
    if length(digits) > 1 then
      canonical := canonical || '.' || substring(digits from 2);
    end if;
    canonical := canonical || 'e' || case when significant_exponent > 0 then '+' else '' end
      || significant_exponent::text;
  end if;

  return value = sign_part || canonical;
exception when others then
  return false;
end;
$$;

create or replace function private.is_valid_note_tags(value jsonb)
returns boolean
language sql
immutable
strict
set search_path = ''
as $$
  select case when jsonb_typeof(value) = 'array' then
    not jsonb_path_exists(value, '$[*] ? (@.type() != "string")')
    and not exists (
      select 1
      from jsonb_array_elements_text(value) as tag(item)
      where btrim(item, U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF') = ''
    )
  else false end
$$;

create or replace function private.is_nonblank_js_string(value text)
returns boolean
language sql
immutable
strict
set search_path = ''
as $$
  select btrim(value, U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF') <> ''
$$;

create or replace function private.is_trimmed_js_string(value text)
returns boolean
language sql
immutable
strict
set search_path = ''
as $$
  select value = btrim(value, U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')
$$;

grant usage on schema private to authenticated, service_role;
revoke all on function private.is_canonical_js_number_id(text) from public, anon;
revoke all on function private.is_valid_note_tags(jsonb) from public, anon;
revoke all on function private.is_nonblank_js_string(text) from public, anon;
revoke all on function private.is_trimmed_js_string(text) from public, anon;
grant execute on function private.is_canonical_js_number_id(text) to authenticated, service_role;
grant execute on function private.is_valid_note_tags(jsonb) to authenticated, service_role;
grant execute on function private.is_nonblank_js_string(text) to authenticated, service_role;
grant execute on function private.is_trimmed_js_string(text) to authenticated, service_role;

-- Report legacy violations without exposing their contents or changing rows.
-- NOT VALID CHECK constraints below continue to enforce all future writes.
do $$
declare legacy_count bigint;
begin
  select count(*) into legacy_count from public.projects where id_is_number and not private.is_canonical_js_number_id(id);
  raise notice 'Legacy preflight [projects.numeric_id_noncanonical]: % row(s)', legacy_count;
  select count(*) into legacy_count from public.goals where id_is_number and not private.is_canonical_js_number_id(id);
  raise notice 'Legacy preflight [goals.numeric_id_noncanonical]: % row(s)', legacy_count;
  select count(*) into legacy_count from public.tasks where id_is_number and not private.is_canonical_js_number_id(id);
  raise notice 'Legacy preflight [tasks.numeric_id_noncanonical]: % row(s)', legacy_count;
  select count(*) into legacy_count from public.habits where id_is_number and not private.is_canonical_js_number_id(id);
  raise notice 'Legacy preflight [habits.numeric_id_noncanonical]: % row(s)', legacy_count;
  select count(*) into legacy_count from public.notes where id_is_number and not private.is_canonical_js_number_id(id);
  raise notice 'Legacy preflight [notes.numeric_id_noncanonical]: % row(s)', legacy_count;
  select count(*) into legacy_count from public.finance where id_is_number and not private.is_canonical_js_number_id(id);
  raise notice 'Legacy preflight [finance.numeric_id_noncanonical]: % row(s)', legacy_count;

  select count(*) into legacy_count from public.notes where not private.is_valid_note_tags(tags);
  raise notice 'Legacy preflight [notes.tags invalid or blank]: % row(s)', legacy_count;

  select count(*) into legacy_count from public.projects where not private.is_nonblank_js_string(name);
  raise notice 'Legacy preflight [projects.name_blank]: % row(s)', legacy_count;
  select count(*) into legacy_count from public.goals where not private.is_nonblank_js_string(title);
  raise notice 'Legacy preflight [goals.title_blank]: % row(s)', legacy_count;
  select count(*) into legacy_count from public.tasks where not private.is_nonblank_js_string(title);
  raise notice 'Legacy preflight [tasks.title_blank]: % row(s)', legacy_count;
  select count(*) into legacy_count from public.habits where not private.is_nonblank_js_string(name);
  raise notice 'Legacy preflight [habits.name_blank]: % row(s)', legacy_count;
  select count(*) into legacy_count from public.finance where not private.is_trimmed_js_string(currency);
  raise notice 'Legacy preflight [finance.currency_untrimmed]: % row(s)', legacy_count;

  with recursive walk(user_id, start_id, start_is_number, ancestor_id, ancestor_is_number) as (
    select user_id, id, id_is_number, parent_task_id, parent_task_id_is_number
    from public.tasks where parent_task_id is not null
    union
    select w.user_id, w.start_id, w.start_is_number, p.parent_task_id, p.parent_task_id_is_number
    from walk w join public.tasks p on p.user_id = w.user_id
      and p.id = w.ancestor_id and p.id_is_number = w.ancestor_is_number
    where p.parent_task_id is not null
  )
  select count(distinct (user_id, start_id, start_is_number)) into legacy_count
  from walk where start_id = ancestor_id and start_is_number = ancestor_is_number;
  raise notice 'Legacy preflight [tasks in dependency cycles]: % row(s)', legacy_count;

  select count(*) into legacy_count from public.notes n where n.linked_entity_type is not null and not (
    case n.linked_entity_type
      when 'tasks' then exists (select 1 from public.tasks t where (t.user_id,t.id,t.id_is_number)=(n.user_id,n.linked_entity_id,n.linked_entity_id_is_number))
      when 'goals' then exists (select 1 from public.goals g where (g.user_id,g.id,g.id_is_number)=(n.user_id,n.linked_entity_id,n.linked_entity_id_is_number))
      when 'projects' then exists (select 1 from public.projects p where (p.user_id,p.id,p.id_is_number)=(n.user_id,n.linked_entity_id,n.linked_entity_id_is_number))
      else false
    end
  );
  raise notice 'Legacy preflight [notes with dangling or unknown targets]: % row(s)', legacy_count;
end;
$$;

alter table public.projects add constraint projects_numeric_id_canonical
  check (not id_is_number or private.is_canonical_js_number_id(id)) not valid;
alter table public.goals add constraint goals_numeric_id_canonical
  check (not id_is_number or private.is_canonical_js_number_id(id)) not valid;
alter table public.tasks add constraint tasks_numeric_id_canonical
  check (not id_is_number or private.is_canonical_js_number_id(id)) not valid;
alter table public.habits add constraint habits_numeric_id_canonical
  check (not id_is_number or private.is_canonical_js_number_id(id)) not valid;
alter table public.notes add constraint notes_numeric_id_canonical
  check (not id_is_number or private.is_canonical_js_number_id(id)) not valid;
alter table public.finance add constraint finance_numeric_id_canonical
  check (not id_is_number or private.is_canonical_js_number_id(id)) not valid;
alter table public.notes add constraint notes_tags_nonblank
  check (private.is_valid_note_tags(tags)) not valid;
alter table public.notes add constraint notes_linked_numeric_id_canonical
  check (linked_entity_id is null or not linked_entity_id_is_number
    or private.is_canonical_js_number_id(linked_entity_id)) not valid;
alter table public.finance add constraint finance_category_numeric_id_canonical
  check (category_id is null or not category_id_is_number
    or private.is_canonical_js_number_id(category_id)) not valid;
alter table public.tasks add constraint tasks_project_numeric_id_canonical
  check (project_id is null or not project_id_is_number
    or private.is_canonical_js_number_id(project_id)) not valid;
alter table public.tasks add constraint tasks_goal_numeric_id_canonical
  check (goal_id is null or not goal_id_is_number
    or private.is_canonical_js_number_id(goal_id)) not valid;
alter table public.tasks add constraint tasks_parent_numeric_id_canonical
  check (parent_task_id is null or not parent_task_id_is_number
    or private.is_canonical_js_number_id(parent_task_id)) not valid;
alter table public.finance add constraint finance_project_numeric_id_canonical
  check (project_id is null or not project_id_is_number
    or private.is_canonical_js_number_id(project_id)) not valid;

alter table public.projects add constraint projects_string_id_nonblank
  check (id_is_number or private.is_nonblank_js_string(id)) not valid;
alter table public.goals add constraint goals_string_id_nonblank
  check (id_is_number or private.is_nonblank_js_string(id)) not valid;
alter table public.tasks add constraint tasks_string_id_nonblank
  check (id_is_number or private.is_nonblank_js_string(id)) not valid;
alter table public.habits add constraint habits_string_id_nonblank
  check (id_is_number or private.is_nonblank_js_string(id)) not valid;
alter table public.notes add constraint notes_string_id_nonblank
  check (id_is_number or private.is_nonblank_js_string(id)) not valid;
alter table public.finance add constraint finance_string_id_nonblank
  check (id_is_number or private.is_nonblank_js_string(id)) not valid;
alter table public.notes add constraint notes_linked_string_id_nonblank
  check (linked_entity_id is null or linked_entity_id_is_number
    or private.is_nonblank_js_string(linked_entity_id)) not valid;
alter table public.tasks add constraint tasks_project_string_id_nonblank
  check (project_id is null or project_id_is_number or private.is_nonblank_js_string(project_id)) not valid;
alter table public.tasks add constraint tasks_goal_string_id_nonblank
  check (goal_id is null or goal_id_is_number or private.is_nonblank_js_string(goal_id)) not valid;
alter table public.tasks add constraint tasks_parent_string_id_nonblank
  check (parent_task_id is null or parent_task_id_is_number or private.is_nonblank_js_string(parent_task_id)) not valid;
alter table public.finance add constraint finance_category_string_id_nonblank
  check (category_id is null or category_id_is_number or private.is_nonblank_js_string(category_id)) not valid;
alter table public.finance add constraint finance_project_string_id_nonblank
  check (project_id is null or project_id_is_number or private.is_nonblank_js_string(project_id)) not valid;
alter table public.projects add constraint projects_name_nonblank_js
  check (private.is_nonblank_js_string(name)) not valid;
alter table public.goals add constraint goals_title_nonblank_js
  check (private.is_nonblank_js_string(title)) not valid;
alter table public.tasks add constraint tasks_title_nonblank_js
  check (private.is_nonblank_js_string(title)) not valid;
alter table public.habits add constraint habits_name_nonblank_js
  check (private.is_nonblank_js_string(name)) not valid;
alter table public.finance add constraint finance_currency_trimmed_js
  check (private.is_trimmed_js_string(currency)) not valid;
alter table public.tasks add constraint tasks_no_self_parent
  check (parent_task_id is null or (id, id_is_number) is distinct from (parent_task_id, parent_task_id_is_number)) not valid;

-- Supabase projects may have broad default grants on public tables. Revoke
-- them explicitly for these collections, then restore only intended API roles.
revoke all on table public.tasks, public.habits, public.goals, public.notes, public.finance, public.projects
  from public, anon, authenticated, service_role;
grant select, insert, update, delete on table
  public.tasks, public.habits, public.goals, public.notes, public.finance, public.projects
  to authenticated, service_role;

-- A note is an FK-like reference. Freeze target identity, because ordinary
-- FK restrictions do not cover this polymorphic relationship.
create or replace function private.prevent_linked_entity_identity_change()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if (new.user_id, new.id, new.id_is_number, new.created_at)
      is distinct from (old.user_id, old.id, old.id_is_number, old.created_at) then
    raise exception 'Entity identity is immutable' using errcode = '23514';
  end if;
  return new;
end;
$$;

create trigger a_tasks_identity_immutable
before update of user_id, id, id_is_number, created_at on public.tasks
for each row execute function private.prevent_linked_entity_identity_change();
create trigger a_goals_identity_immutable
before update of user_id, id, id_is_number, created_at on public.goals
for each row execute function private.prevent_linked_entity_identity_change();
create trigger a_projects_identity_immutable
before update of user_id, id, id_is_number, created_at on public.projects
for each row execute function private.prevent_linked_entity_identity_change();
create trigger a_habits_identity_immutable
before update of user_id, id, id_is_number, created_at on public.habits
for each row execute function private.prevent_linked_entity_identity_change();
create trigger a_notes_identity_immutable
before update of user_id, id, id_is_number, created_at on public.notes
for each row execute function private.prevent_linked_entity_identity_change();
create trigger a_finance_identity_immutable
before update of user_id, id, id_is_number, created_at on public.finance
for each row execute function private.prevent_linked_entity_identity_change();

create index tasks_project_fk_idx on public.tasks (user_id, project_id, project_id_is_number)
  where project_id is not null;
create index tasks_goal_fk_idx on public.tasks (user_id, goal_id, goal_id_is_number)
  where goal_id is not null;
create index tasks_parent_fk_idx on public.tasks (user_id, parent_task_id, parent_task_id_is_number)
  where parent_task_id is not null;
create index finance_project_fk_idx on public.finance (user_id, project_id, project_id_is_number)
  where project_id is not null;
create index notes_linked_entity_idx
  on public.notes (user_id, linked_entity_type, linked_entity_id, linked_entity_id_is_number)
  where linked_entity_type is not null;

-- Validate each newly added CHECK when existing rows permit it. Legacy
-- violations keep only their affected constraint NOT VALID while new writes
-- remain checked. Never rewrite or discard legacy values during upgrade.
do $$
declare item record;
begin
  for item in
    select c.conname, c.conrelid::regclass as relation_name
    from pg_catalog.pg_constraint c
    where c.convalidated = false and c.contype = 'c'
      and c.conname = any(array[
        'projects_numeric_id_canonical','goals_numeric_id_canonical','tasks_numeric_id_canonical','habits_numeric_id_canonical','notes_numeric_id_canonical','finance_numeric_id_canonical',
        'notes_tags_nonblank','notes_linked_numeric_id_canonical','finance_category_numeric_id_canonical','tasks_project_numeric_id_canonical','tasks_goal_numeric_id_canonical','tasks_parent_numeric_id_canonical','finance_project_numeric_id_canonical',
        'projects_string_id_nonblank','goals_string_id_nonblank','tasks_string_id_nonblank','habits_string_id_nonblank','notes_string_id_nonblank','finance_string_id_nonblank','notes_linked_string_id_nonblank','tasks_project_string_id_nonblank','tasks_goal_string_id_nonblank','tasks_parent_string_id_nonblank','finance_category_string_id_nonblank','finance_project_string_id_nonblank',
        'projects_name_nonblank_js','goals_title_nonblank_js','tasks_title_nonblank_js','habits_name_nonblank_js','finance_currency_trimmed_js','tasks_no_self_parent'
      ])
    order by c.conrelid, c.conname
  loop
    begin
      execute format('alter table %s validate constraint %I', item.relation_name, item.conname);
    exception when check_violation then
      raise notice 'Legacy preflight constraint %.% remains NOT VALID; existing rows need reviewed remediation', item.relation_name, item.conname;
    end;
  end loop;
end;
$$;

create or replace function private.lock_task_dependency_user()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  -- This BEFORE trigger obtains the lock before the statement changes rows.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(new.user_id::text, 45101)
  );
  return new;
end;
$$;

create or replace function private.assert_task_graph_acyclic(target_user uuid)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if exists (
    with recursive walk(start_id, start_is_number, ancestor_id, ancestor_is_number) as (
      select t.id, t.id_is_number, t.parent_task_id, t.parent_task_id_is_number
      from public.tasks t
      where t.user_id = target_user and t.parent_task_id is not null
      union
      select w.start_id, w.start_is_number, p.parent_task_id, p.parent_task_id_is_number
      from walk w
      join public.tasks p on p.user_id = target_user
        and p.id = w.ancestor_id and p.id_is_number = w.ancestor_is_number
      where p.parent_task_id is not null
    )
    select 1 from walk
    where start_id = ancestor_id and start_is_number = ancestor_is_number
  ) then
    raise exception 'Task dependency cycle is not allowed' using errcode = '23514';
  end if;
end;
$$;

create or replace function private.check_inserted_task_graphs()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare affected_user uuid;
begin
  for affected_user in select distinct user_id from new_task_rows order by user_id loop
    perform private.assert_task_graph_acyclic(affected_user);
  end loop;
  return null;
end;
$$;

create or replace function private.check_updated_task_graphs()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare affected_user uuid;
begin
  for affected_user in select distinct user_id from changed_task_rows order by user_id loop
    perform private.assert_task_graph_acyclic(affected_user);
  end loop;
  return null;
end;
$$;

create trigger tasks_lock_dependency_user
before insert or update of user_id, id, id_is_number, parent_task_id, parent_task_id_is_number
on public.tasks for each row execute function private.lock_task_dependency_user();
create trigger tasks_check_inserted_graphs
after insert on public.tasks referencing new table as new_task_rows
for each statement execute function private.check_inserted_task_graphs();
create trigger tasks_check_updated_graphs
after update on public.tasks referencing new table as changed_task_rows
for each statement execute function private.check_updated_task_graphs();

-- Auth deletes can arrive through Supabase Auth's admin API. Clean this one
-- user's collections in dependency order before auth.users cascades run.
-- The trigger function is not executable by API roles directly.
create or replace function private.cleanup_user_collections_before_auth_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.notes where user_id = old.id;
  update public.tasks
    set parent_task_id = null, parent_task_id_is_number = null
    where user_id = old.id and parent_task_id is not null;
  delete from public.finance where user_id = old.id;
  delete from public.tasks where user_id = old.id;
  delete from public.goals where user_id = old.id;
  delete from public.projects where user_id = old.id;
  delete from public.habits where user_id = old.id;
  return old;
end;
$$;

revoke all on function private.check_note_link_target() from public, anon, authenticated;
revoke all on function private.restrict_delete_when_note_linked() from public, anon, authenticated;
revoke all on function private.prevent_linked_entity_identity_change() from public, anon, authenticated;
revoke all on function private.lock_task_dependency_user() from public, anon, authenticated;
revoke all on function private.assert_task_graph_acyclic(uuid) from public, anon;
grant execute on function private.assert_task_graph_acyclic(uuid) to authenticated, service_role;
revoke all on function private.check_inserted_task_graphs() from public, anon, authenticated;
revoke all on function private.check_updated_task_graphs() from public, anon, authenticated;
revoke all on function private.cleanup_user_collections_before_auth_delete() from public, anon, authenticated, service_role;

create trigger auth_user_cleanup_productivity_collections
before delete on auth.users
for each row execute function private.cleanup_user_collections_before_auth_delete();
