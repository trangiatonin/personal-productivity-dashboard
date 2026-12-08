-- Initial Supabase schema for the six validated productivity collections.
-- Record IDs use text plus an explicit type bit to distinguish 1 from "1".

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create table public.projects (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  id_is_number boolean not null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  name text not null check (length(btrim(name)) > 0),
  description text not null,
  status text not null check (status in ('active', 'completed', 'paused', 'archived')),
  start_date date,
  target_date date,
  completed_at timestamptz,
  color text,
  constraint projects_pkey primary key (user_id, id, id_is_number),
  constraint projects_id_valid check (
    (id_is_number and id ~ '^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$')
    or (not id_is_number and length(btrim(id)) > 0)
  )
);

create table public.goals (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  id_is_number boolean not null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  title text not null check (length(btrim(title)) > 0),
  description text not null,
  status text not null check (status in ('active', 'completed', 'paused', 'archived')),
  target_value double precision,
  current_value double precision,
  unit text,
  start_date date,
  target_date date,
  completed_at timestamptz,
  constraint goals_pkey primary key (user_id, id, id_is_number),
  constraint goals_id_valid check (
    (id_is_number and id ~ '^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$')
    or (not id_is_number and length(btrim(id)) > 0)
  ),
  constraint goals_target_value_finite check (target_value is null or target_value not in ('Infinity'::float8, '-Infinity'::float8, 'NaN'::float8)),
  constraint goals_current_value_finite check (current_value is null or current_value not in ('Infinity'::float8, '-Infinity'::float8, 'NaN'::float8))
);

create table public.tasks (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  id_is_number boolean not null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  title text not null check (length(btrim(title)) > 0),
  description text not null,
  status text not null check (status in ('todo', 'in_progress', 'done', 'cancelled')),
  priority text not null check (priority in ('low', 'medium', 'high')),
  due_at timestamptz,
  start_at timestamptz,
  completed_at timestamptz,
  project_id text,
  project_id_is_number boolean,
  goal_id text,
  goal_id_is_number boolean,
  parent_task_id text,
  parent_task_id_is_number boolean,
  constraint tasks_pkey primary key (user_id, id, id_is_number),
  constraint tasks_id_valid check (
    (id_is_number and id ~ '^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$')
    or (not id_is_number and length(btrim(id)) > 0)
  ),
  constraint tasks_project_reference_pair check ((project_id is null) = (project_id_is_number is null)),
  constraint tasks_goal_reference_pair check ((goal_id is null) = (goal_id_is_number is null)),
  constraint tasks_parent_reference_pair check ((parent_task_id is null) = (parent_task_id_is_number is null)),
  constraint tasks_project_fk foreign key (user_id, project_id, project_id_is_number)
    references public.projects(user_id, id, id_is_number) on delete restrict,
  constraint tasks_goal_fk foreign key (user_id, goal_id, goal_id_is_number)
    references public.goals(user_id, id, id_is_number) on delete restrict,
  constraint tasks_parent_fk foreign key (user_id, parent_task_id, parent_task_id_is_number)
    references public.tasks(user_id, id, id_is_number) on delete restrict
);

create table public.habits (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  id_is_number boolean not null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  name text not null check (length(btrim(name)) > 0),
  description text not null,
  unit text not null,
  is_archived boolean not null,
  start_date date not null,
  end_date date,
  schedule jsonb not null check (jsonb_typeof(schedule) = 'object'),
  target jsonb not null check (jsonb_typeof(target) = 'object'),
  constraint habits_pkey primary key (user_id, id, id_is_number),
  constraint habits_id_valid check (
    (id_is_number and id ~ '^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$')
    or (not id_is_number and length(btrim(id)) > 0)
  )
);

create table public.notes (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  id_is_number boolean not null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  title text not null,
  content text not null,
  tags jsonb not null check (jsonb_typeof(tags) = 'array' and jsonb_path_exists(tags, '$[*] ? (@.type() != "string")') = false),
  is_pinned boolean not null,
  linked_entity_type text,
  linked_entity_id text,
  linked_entity_id_is_number boolean,
  constraint notes_pkey primary key (user_id, id, id_is_number),
  constraint notes_id_valid check (
    (id_is_number and id ~ '^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$')
    or (not id_is_number and length(btrim(id)) > 0)
  ),
  constraint notes_linked_entity_pair check (
    (linked_entity_type is null and linked_entity_id is null and linked_entity_id_is_number is null)
    or (linked_entity_type in ('tasks', 'goals', 'projects') and linked_entity_id is not null and linked_entity_id_is_number is not null)
  ),
  constraint notes_linked_entity_id_valid check (
    linked_entity_id is null or
    (linked_entity_id_is_number and linked_entity_id ~ '^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$')
    or (not linked_entity_id_is_number and length(btrim(linked_entity_id)) > 0)
  )
);

create table public.finance (
  user_id uuid not null references auth.users(id) on delete cascade,
  id text not null,
  id_is_number boolean not null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  type text not null check (type in ('income', 'expense')),
  amount_minor bigint not null check (amount_minor > 0 and amount_minor <= 9007199254740991),
  currency text not null check (length(btrim(currency)) > 0 and currency = btrim(currency)),
  category_id text,
  category_id_is_number boolean,
  description text not null,
  occurred_at timestamptz not null,
  project_id text,
  project_id_is_number boolean,
  constraint finance_pkey primary key (user_id, id, id_is_number),
  constraint finance_id_valid check (
    (id_is_number and id ~ '^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$')
    or (not id_is_number and length(btrim(id)) > 0)
  ),
  constraint finance_category_reference_pair check ((category_id is null) = (category_id_is_number is null)),
  constraint finance_category_id_valid check (
    category_id is null or
    (category_id_is_number and category_id ~ '^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$')
    or (not category_id_is_number and length(btrim(category_id)) > 0)
  ),
  constraint finance_project_reference_pair check ((project_id is null) = (project_id_is_number is null)),
  constraint finance_project_fk foreign key (user_id, project_id, project_id_is_number)
    references public.projects(user_id, id, id_is_number) on delete restrict
);

-- Polymorphic note links cannot be represented by a normal FK. Validate their
-- target on insert/update, and prevent deleting a referenced target.
create function private.check_note_link_target()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_exists boolean;
begin
  if new.linked_entity_type is null then
    return new;
  end if;
  if new.linked_entity_type = 'tasks' then
    select exists(select 1 from public.tasks t where (t.user_id, t.id, t.id_is_number) = (new.user_id, new.linked_entity_id, new.linked_entity_id_is_number)) into target_exists;
  elsif new.linked_entity_type = 'goals' then
    select exists(select 1 from public.goals g where (g.user_id, g.id, g.id_is_number) = (new.user_id, new.linked_entity_id, new.linked_entity_id_is_number)) into target_exists;
  elsif new.linked_entity_type = 'projects' then
    select exists(select 1 from public.projects p where (p.user_id, p.id, p.id_is_number) = (new.user_id, new.linked_entity_id, new.linked_entity_id_is_number)) into target_exists;
  else
    raise exception 'Unsupported linked entity type' using errcode = '23514';
  end if;
  if not target_exists then
    raise exception 'Linked entity does not exist for this user' using errcode = '23503';
  end if;
  return new;
end;
$$;

create function private.restrict_delete_when_note_linked()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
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

revoke all on function private.check_note_link_target() from public, anon, authenticated;
revoke all on function private.restrict_delete_when_note_linked() from public, anon, authenticated;
create trigger notes_check_link_target before insert or update of user_id, linked_entity_type, linked_entity_id, linked_entity_id_is_number on public.notes for each row execute function private.check_note_link_target();
create trigger tasks_restrict_note_linked_delete before delete on public.tasks for each row execute function private.restrict_delete_when_note_linked('tasks');
create trigger goals_restrict_note_linked_delete before delete on public.goals for each row execute function private.restrict_delete_when_note_linked('goals');
create trigger projects_restrict_note_linked_delete before delete on public.projects for each row execute function private.restrict_delete_when_note_linked('projects');

alter table public.tasks enable row level security;
alter table public.habits enable row level security;
alter table public.goals enable row level security;
alter table public.notes enable row level security;
alter table public.finance enable row level security;
alter table public.projects enable row level security;

grant select, insert, update, delete on public.tasks, public.habits, public.goals, public.notes, public.finance, public.projects to authenticated;

do $$
declare
  table_name text;
begin
  foreach table_name in array array['tasks', 'habits', 'goals', 'notes', 'finance', 'projects'] loop
    execute format('create policy %I on public.%I for select to authenticated using (user_id = (select auth.uid()))', table_name || '_select_own', table_name);
    execute format('create policy %I on public.%I for insert to authenticated with check (user_id = (select auth.uid()))', table_name || '_insert_own', table_name);
    execute format('create policy %I on public.%I for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()))', table_name || '_update_own', table_name);
    execute format('create policy %I on public.%I for delete to authenticated using (user_id = (select auth.uid()))', table_name || '_delete_own', table_name);
  end loop;
end;
$$;
