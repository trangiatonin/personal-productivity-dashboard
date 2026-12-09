-- Follow-up correction for environments where 00001 was already applied.
-- This migration is safe after the corrected 00001 as well.

create or replace function private.check_note_link_target()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare target_found boolean := false;
begin
  if new.linked_entity_type is null then return new; end if;
  if auth.uid() is not null and new.user_id is distinct from auth.uid() then
    raise exception 'Linked entity is unavailable' using errcode = '23503';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    pg_catalog.jsonb_build_array(new.user_id::text,new.linked_entity_type,new.linked_entity_id,new.linked_entity_id_is_number)::text,45102));
  if new.linked_entity_type = 'tasks' then
    perform 1 from public.tasks t where t.user_id=new.user_id and t.id=new.linked_entity_id and t.id_is_number=new.linked_entity_id_is_number for key share;
    target_found := found;
  elsif new.linked_entity_type = 'goals' then
    perform 1 from public.goals g where g.user_id=new.user_id and g.id=new.linked_entity_id and g.id_is_number=new.linked_entity_id_is_number for key share;
    target_found := found;
  elsif new.linked_entity_type = 'projects' then
    perform 1 from public.projects p where p.user_id=new.user_id and p.id=new.linked_entity_id and p.id_is_number=new.linked_entity_id_is_number for key share;
    target_found := found;
  end if;
  if not target_found then raise exception 'Linked entity is unavailable' using errcode = '23503'; end if;
  return new;
end;
$$;

create or replace function private.lock_task_dependency_user()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(new.user_id::text,45101));
  return new;
end;
$$;

create or replace function private.assert_task_graph_acyclic(target_user uuid)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  if exists (
    with recursive walk(start_id,start_is_number,ancestor_id,ancestor_is_number) as (
      select t.id,t.id_is_number,t.parent_task_id,t.parent_task_id_is_number from public.tasks t
      where t.user_id=target_user and t.parent_task_id is not null
      union
      select w.start_id,w.start_is_number,p.parent_task_id,p.parent_task_id_is_number from walk w
      join public.tasks p on p.user_id=target_user and p.id=w.ancestor_id and p.id_is_number=w.ancestor_is_number
      where p.parent_task_id is not null
    ) select 1 from walk where start_id=ancestor_id and start_is_number=ancestor_is_number
  ) then raise exception 'Task dependency cycle is not allowed' using errcode='23514'; end if;
end;
$$;

create or replace function private.check_inserted_task_graphs()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare affected_user uuid;
begin
  for affected_user in select distinct user_id from new_task_rows order by user_id loop
    perform private.assert_task_graph_acyclic(affected_user);
  end loop;
  return null;
end;
$$;

create or replace function private.check_updated_task_graphs()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare affected_user uuid;
begin
  for affected_user in select distinct user_id from changed_task_rows order by user_id loop
    perform private.assert_task_graph_acyclic(affected_user);
  end loop;
  return null;
end;
$$;

drop trigger if exists tasks_prevent_dependency_cycle on public.tasks;
drop trigger if exists tasks_lock_dependency_user on public.tasks;
drop trigger if exists tasks_check_inserted_graphs on public.tasks;
drop trigger if exists tasks_check_updated_graphs on public.tasks;
create trigger tasks_lock_dependency_user before insert or update of user_id,id,id_is_number,parent_task_id,parent_task_id_is_number
  on public.tasks for each row execute function private.lock_task_dependency_user();
create trigger tasks_check_inserted_graphs after insert on public.tasks referencing new table as new_task_rows
  for each statement execute function private.check_inserted_task_graphs();
create trigger tasks_check_updated_graphs after update on public.tasks referencing new table as changed_task_rows
  for each statement execute function private.check_updated_task_graphs();

do $$ begin
  if not exists (select 1 from pg_catalog.pg_constraint where conrelid='public.tasks'::regclass and conname='tasks_no_self_parent') then
    alter table public.tasks add constraint tasks_no_self_parent
      check (parent_task_id is null or (id,id_is_number) is distinct from (parent_task_id,parent_task_id_is_number)) not valid;
  end if;
end $$;

do $$ declare item text; begin
  foreach item in array array['habits','notes','finance'] loop
    execute format('drop trigger if exists a_%I_identity_immutable on public.%I',item,item);
    execute format('create trigger a_%I_identity_immutable before update of user_id,id,id_is_number,created_at on public.%I for each row execute function private.prevent_linked_entity_identity_change()',item,item);
  end loop;
end $$;

grant execute on function private.assert_task_graph_acyclic(uuid) to authenticated,service_role;
revoke all on function private.assert_task_graph_acyclic(uuid) from public,anon;
revoke all on function private.lock_task_dependency_user() from public,anon,authenticated,service_role;
revoke all on function private.check_inserted_task_graphs() from public,anon,authenticated,service_role;
revoke all on function private.check_updated_task_graphs() from public,anon,authenticated,service_role;
