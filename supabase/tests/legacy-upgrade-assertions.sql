do $$
declare row_count integer; constraint_validated boolean; failure_state text;
begin
  select count(*) into row_count from public.projects where user_id='42000000-0000-4000-8000-000000000001' and id in ('1.0','-0','legacy-space');
  if row_count <> 3 then raise exception 'legacy project rows were lost or changed'; end if;
  if not exists (select 1 from public.notes where id='legacy-note' and tags='[""]'::jsonb and linked_entity_id='missing-task') then
    raise exception 'legacy dangling note or empty tag was lost or changed';
  end if;
  select count(*) into row_count from public.tasks where id in ('legacy-cycle-a','legacy-cycle-b');
  if row_count <> 2 then raise exception 'legacy cycle tasks were lost'; end if;
  if not exists (select 1 from public.tasks where user_id='42000000-0000-4000-8000-000000000001'
      and id='1.0' and id_is_number and parent_task_id='legacy-auth-parent' and parent_task_id_is_number=false) then
    raise exception 'legacy Auth deletion child fixture or parent reference changed';
  end if;
  select count(*) into row_count from public.projects where user_id='42000000-0000-4000-8000-000000000001'
    and id_is_number and not private.is_canonical_js_number_id(id);
  if row_count <> 2 then raise exception 'numeric alias preflight expected 2 rows, found %', row_count; end if;
  select count(*) into row_count from public.notes where not private.is_valid_note_tags(tags);
  if row_count <> 1 then raise exception 'empty-tag preflight expected 1 row, found %', row_count; end if;
  select count(*) into row_count from public.projects where not private.is_nonblank_js_string(name);
  if row_count <> 1 then raise exception 'Unicode whitespace preflight expected 1 row, found %', row_count; end if;
  select count(*) into row_count from public.notes n where not exists (
    select 1 from public.tasks t where (t.user_id,t.id,t.id_is_number)=(n.user_id,n.linked_entity_id,n.linked_entity_id_is_number)
  );
  if row_count <> 1 then raise exception 'dangling note preflight expected 1 row, found %', row_count; end if;
  with recursive walk(start_id,start_is_number,ancestor_id,ancestor_is_number) as (
    select id,id_is_number,parent_task_id,parent_task_id_is_number from public.tasks where parent_task_id is not null
    union
    select w.start_id,w.start_is_number,t.parent_task_id,t.parent_task_id_is_number from walk w
    join public.tasks t on t.id=w.ancestor_id and t.id_is_number=w.ancestor_is_number and t.user_id='42000000-0000-4000-8000-000000000001'
    where t.parent_task_id is not null
  ) select count(distinct (start_id,start_is_number)) into row_count from walk
    where start_id=ancestor_id and start_is_number=ancestor_is_number;
  if row_count <> 2 then raise exception 'task-cycle preflight expected 2 rows, found %', row_count; end if;

  select convalidated into constraint_validated from pg_catalog.pg_constraint where conname='projects_numeric_id_canonical';
  if constraint_validated then raise exception 'numeric ID constraint unexpectedly validated over legacy aliases'; end if;
  select convalidated into constraint_validated from pg_catalog.pg_constraint where conname='notes_tags_nonblank';
  if constraint_validated then raise exception 'tags constraint unexpectedly validated over legacy empty tag'; end if;
  select convalidated into constraint_validated from pg_catalog.pg_constraint where conname='tasks_numeric_id_canonical';
  if constraint_validated then raise exception 'Auth deletion child fixture expected tasks_numeric_id_canonical to remain NOT VALID'; end if;
  select convalidated into constraint_validated from pg_catalog.pg_constraint where conname='tasks_no_self_parent';
  if not constraint_validated then raise exception 'unrelated self-parent constraint failed to validate'; end if;

  begin
    insert into public.projects (user_id,id,id_is_number,created_at,updated_at,name,description,status)
    values ('42000000-0000-4000-8000-000000000001','new-alias',true,now(),now(),'Valid','','active');
    raise exception 'new noncanonical numeric ID was accepted';
  exception when check_violation then get stacked diagnostics failure_state = returned_sqlstate;
  end;
  if failure_state <> '23514' then raise exception 'unexpected SQLSTATE for new numeric ID: %', failure_state; end if;

  begin
    insert into public.notes (user_id,id,id_is_number,created_at,updated_at,title,content,tags,is_pinned)
    values ('42000000-0000-4000-8000-000000000001','new-empty-tag',false,now(),now(),'','','[""]',false);
    raise exception 'new empty tag was accepted';
  exception when check_violation then get stacked diagnostics failure_state = returned_sqlstate;
  end;
  if failure_state <> '23514' then raise exception 'unexpected SQLSTATE for new empty tag: %', failure_state; end if;

  raise notice 'PASS: legacy upgrade data preserved; affected constraints remain NOT VALID; new rows rejected';
end;
$$;
