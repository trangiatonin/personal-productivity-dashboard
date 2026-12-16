begin;
select * from no_plan();

select ok(not has_schema_privilege('anon', 'private', 'USAGE'), 'anon cannot access the private function schema');
select ok(has_schema_privilege('authenticated', 'private', 'USAGE'), 'authenticated has private schema usage for safe checks');
select ok(has_schema_privilege('service_role', 'private', 'USAGE'), 'service_role has private schema usage for safe checks');
select ok(not has_table_privilege('anon', 'public.tasks', 'SELECT'), 'anon has no direct collection table grant');
select ok(not has_function_privilege('authenticated', 'private.check_note_link_target()', 'EXECUTE'), 'authenticated cannot call the note trigger function');
select ok(not has_function_privilege('service_role', 'private.cleanup_user_collections_before_auth_delete()', 'EXECUTE'), 'service_role cannot directly call the account cleanup function');
select ok(has_function_privilege('authenticated', 'private.is_canonical_js_number_id(text)', 'EXECUTE'), 'authenticated can use the safe numeric ID constraint helper');
select ok(not has_function_privilege('public', 'private.is_canonical_js_number_id(text)', 'EXECUTE'), 'PUBLIC cannot execute numeric ID helper');
select ok(not has_function_privilege('anon', 'private.is_valid_note_tags(jsonb)', 'EXECUTE'), 'anon cannot execute tags helper');
select ok(not has_function_privilege('anon', 'private.is_canonical_js_number_id(text)', 'EXECUTE'), 'anon cannot execute numeric ID helper');
select ok(not has_function_privilege('public', 'private.is_valid_note_tags(jsonb)', 'EXECUTE'), 'PUBLIC cannot execute tags helper');
select ok(not has_function_privilege('anon', 'private.is_nonblank_js_string(text)', 'EXECUTE'), 'anon cannot execute nonblank helper');
select ok(not has_function_privilege('public', 'private.is_nonblank_js_string(text)', 'EXECUTE'), 'PUBLIC cannot execute nonblank helper');
select ok(not has_function_privilege('anon', 'private.is_trimmed_js_string(text)', 'EXECUTE'), 'anon cannot execute trimmed helper');
select ok(not has_function_privilege('public', 'private.is_trimmed_js_string(text)', 'EXECUTE'), 'PUBLIC cannot execute trimmed helper');
select ok(has_function_privilege('service_role', 'private.is_valid_note_tags(jsonb)', 'EXECUTE'), 'service_role can use the safe tags constraint helper');
select ok(has_function_privilege('authenticated', 'private.is_valid_note_tags(jsonb)', 'EXECUTE'), 'authenticated can use tags constraint helper');
select ok(has_function_privilege('service_role', 'private.is_nonblank_js_string(text)', 'EXECUTE'), 'service_role can use nonblank constraint helper');
select ok(has_function_privilege('authenticated', 'private.is_trimmed_js_string(text)', 'EXECUTE'), 'authenticated can use trimmed constraint helper');

insert into auth.users (id, aud, role, email, encrypted_password)
values
  ('41000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'task451a@example.invalid', ''),
  ('41000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'task451b@example.invalid', '');

insert into public.projects (user_id, id, id_is_number, created_at, updated_at, name, description, status)
values
  ('41000000-0000-4000-8000-000000000001', 'project-a', false, now(), now(), 'Project A', '', 'active'),
  ('41000000-0000-4000-8000-000000000002', 'project-b', false, now(), now(), 'Project B', '', 'active');
insert into public.goals (user_id, id, id_is_number, created_at, updated_at, title, description, status)
values ('41000000-0000-4000-8000-000000000001', 'goal-a', false, now(), now(), 'Goal A', '', 'active');
insert into public.tasks (user_id, id, id_is_number, created_at, updated_at, title, description, status, priority, project_id, project_id_is_number, goal_id, goal_id_is_number)
values
  ('41000000-0000-4000-8000-000000000001', 'a-root', false, now(), now(), 'Root A', '', 'todo', 'low', 'project-a', false, 'goal-a', false),
  ('41000000-0000-4000-8000-000000000001', 'a-child', false, now(), now(), 'Child A', '', 'todo', 'low', null, null, null, null),
  ('41000000-0000-4000-8000-000000000001', 'cycle-1', false, now(), now(), 'Cycle 1', '', 'todo', 'low', null, null, null, null),
  ('41000000-0000-4000-8000-000000000001', 'cycle-2', false, now(), now(), 'Cycle 2', '', 'todo', 'low', null, null, null, null),
  ('41000000-0000-4000-8000-000000000001', 'cycle-3', false, now(), now(), 'Cycle 3', '', 'todo', 'low', null, null, null, null),
  ('41000000-0000-4000-8000-000000000002', 'b-task', false, now(), now(), 'Task B', '', 'todo', 'low', null, null, null, null);
insert into public.habits (user_id, id, id_is_number, created_at, updated_at, name, description, unit, is_archived, start_date, schedule, target)
values ('41000000-0000-4000-8000-000000000001', 'habit-a', false, now(), now(), 'Habit A', '', '', false, current_date, '{}'::jsonb, '{}'::jsonb);
insert into public.finance (user_id, id, id_is_number, created_at, updated_at, type, amount_minor, currency, description, occurred_at, project_id, project_id_is_number)
values ('41000000-0000-4000-8000-000000000001', 'finance-a', false, now(), now(), 'expense', 1, 'VND', '', now(), 'project-a', false);

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"41000000-0000-4000-8000-000000000001","role":"authenticated"}', true);

select is((select count(*)::integer from public.tasks), 5, 'User A can read only their tasks');
select is((select count(*)::integer from public.tasks where user_id = '41000000-0000-4000-8000-000000000002'), 0, 'User A cannot read User B tasks');
select throws_ok($$insert into public.tasks (user_id, id, id_is_number, created_at, updated_at, title, description, status, priority) values ('41000000-0000-4000-8000-000000000002', 'forbidden', false, now(), now(), 'Forbidden', '', 'todo', 'low')$$, '42501', null, 'RLS blocks inserts for another user');
select lives_ok($$update public.tasks set title = 'Changed by A' where user_id = '41000000-0000-4000-8000-000000000002'$$, 'RLS silently filters updates to another user rows');
select lives_ok($$delete from public.tasks where user_id = '41000000-0000-4000-8000-000000000002'$$, 'RLS silently filters deletes of another user rows');
reset role;
select is((select count(*)::integer from public.tasks where user_id = '41000000-0000-4000-8000-000000000002' and title = 'Task B'), 1, 'User A update and delete left User B row unchanged');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"41000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
select lives_ok($$update public.tasks set title = 'Changed by A' where id = 'a-root'$$, 'User A can update their own task');
select lives_ok($$delete from public.tasks where id = 'a-child'$$, 'User A can delete their own task');

select lives_ok($$insert into public.notes (user_id, id, id_is_number, created_at, updated_at, title, content, tags, is_pinned, linked_entity_type, linked_entity_id, linked_entity_id_is_number) values ('41000000-0000-4000-8000-000000000001', 'note-a', false, now(), now(), '', '', '["valid"]', false, 'tasks', 'a-root', false)$$, 'User A can link a note to their own task');
select lives_ok($$insert into public.notes (user_id, id, id_is_number, created_at, updated_at, title, content, tags, is_pinned, linked_entity_type, linked_entity_id, linked_entity_id_is_number) values ('41000000-0000-4000-8000-000000000001', 'note-goal', false, now(), now(), '', '', '[]', false, 'goals', 'goal-a', false)$$, 'Goal note link is valid');
select lives_ok($$insert into public.notes (user_id, id, id_is_number, created_at, updated_at, title, content, tags, is_pinned, linked_entity_type, linked_entity_id, linked_entity_id_is_number) values ('41000000-0000-4000-8000-000000000001', 'note-project', false, now(), now(), '', '', '[]', false, 'projects', 'project-a', false)$$, 'Project note link is valid');
select throws_ok($$insert into public.notes (user_id, id, id_is_number, created_at, updated_at, title, content, tags, is_pinned, linked_entity_type, linked_entity_id, linked_entity_id_is_number) values ('41000000-0000-4000-8000-000000000001', 'note-cross', false, now(), now(), '', '', '[]', false, 'tasks', 'b-task', false)$$, '23503', 'Linked entity is unavailable', 'Cross-user note target is unavailable');
select throws_ok($$insert into public.notes (user_id, id, id_is_number, created_at, updated_at, title, content, tags, is_pinned, linked_entity_type, linked_entity_id, linked_entity_id_is_number) values ('41000000-0000-4000-8000-000000000001', 'note-missing', false, now(), now(), '', '', '[]', false, 'tasks', 'missing', false)$$, '23503', 'Linked entity is unavailable', 'Missing note target uses the same error');
select throws_ok($$update public.notes set linked_entity_id = 'missing' where id = 'note-a'$$, '23503', 'Linked entity is unavailable', 'Note reference update validates target');
select throws_ok($$update public.notes set linked_entity_id = 'b-task' where id = 'note-a'$$, '23503', 'Linked entity is unavailable', 'Note reference update rejects another user');
select throws_ok($$update public.notes set tags = '[" \t\n "]'::jsonb where id = 'note-a'$$, '23514', null, 'Whitespace-only tags are rejected');
select throws_ok($$update public.tasks set id = 'changed-id' where id = 'a-root'$$, '23514', 'Entity identity is immutable', 'Task identity cannot change');
select throws_ok($$update public.tasks set created_at = now() + interval '1 second' where id = 'a-root'$$, '23514', 'Entity identity is immutable', 'Task created_at is immutable');
select throws_ok($$update public.tasks set id_is_number = true where id = 'a-root'$$, '23514', 'Entity identity is immutable', 'Task typed ID is immutable');
select throws_ok($$update public.goals set id = 'changed-id' where id = 'goal-a'$$, '23514', 'Entity identity is immutable', 'Goal identity cannot change');
select throws_ok($$update public.projects set id = 'changed-id' where id = 'project-a'$$, '23514', 'Entity identity is immutable', 'Project identity cannot change');
select throws_ok($$update public.projects set id_is_number = true where id = 'project-a'$$, '23514', 'Entity identity is immutable', 'Project typed ID is immutable');
select throws_ok($$update public.goals set created_at = now() + interval '1 second' where id = 'goal-a'$$, '23514', 'Entity identity is immutable', 'Goal created_at is immutable');
select throws_ok($$update public.habits set id = 'changed-id' where id = 'habit-a'$$, '23514', 'Entity identity is immutable', 'Habit identity cannot change');
select throws_ok($$update public.notes set id = 'changed-id' where id = 'note-a'$$, '23514', 'Entity identity is immutable', 'Note identity cannot change');
select throws_ok($$update public.finance set id = 'changed-id' where id = 'finance-a'$$, '23514', 'Entity identity is immutable', 'Finance identity cannot change');
select throws_ok($$update public.notes set id_is_number = true where id = 'note-a'$$, '23514', 'Entity identity is immutable', 'Note typed ID is immutable');
select throws_ok($$update public.finance set created_at = now() + interval '1 second' where id = 'finance-a'$$, '23514', 'Entity identity is immutable', 'Finance created_at is immutable');
select throws_ok($$update public.goals set id_is_number = true where id = 'goal-a'$$, '23514', 'Entity identity is immutable', 'Goal typed ID is immutable');
select throws_ok($$update public.projects set created_at = now() + interval '1 second' where id = 'project-a'$$, '23514', 'Entity identity is immutable', 'Project created_at is immutable');
select throws_ok($$update public.habits set id_is_number = true where id = 'habit-a'$$, '23514', 'Entity identity is immutable', 'Habit typed ID is immutable');
select throws_ok($$update public.habits set created_at = now() + interval '1 second' where id = 'habit-a'$$, '23514', 'Entity identity is immutable', 'Habit created_at is immutable');
select throws_ok($$update public.notes set created_at = now() + interval '1 second' where id = 'note-a'$$, '23514', 'Entity identity is immutable', 'Note created_at is immutable');
select throws_ok($$update public.goals set user_id = '41000000-0000-4000-8000-000000000002' where id = 'goal-a'$$, '23514', 'Entity identity is immutable', 'Goal user ownership is immutable');
select throws_ok($$update public.projects set user_id = '41000000-0000-4000-8000-000000000002' where id = 'project-a'$$, '23514', 'Entity identity is immutable', 'Project user ownership is immutable');
select throws_ok($$update public.tasks set user_id = '41000000-0000-4000-8000-000000000002' where id = 'a-root'$$, '23514', 'Entity identity is immutable', 'Task user ownership is immutable');
select throws_ok($$update public.notes set user_id = '41000000-0000-4000-8000-000000000002' where id = 'note-a'$$, '23514', 'Entity identity is immutable', 'Note user ownership is immutable');
select throws_ok($$update public.finance set user_id = '41000000-0000-4000-8000-000000000002' where id = 'finance-a'$$, '23514', 'Entity identity is immutable', 'Finance user ownership is immutable');
select throws_ok($$update public.finance set id_is_number = true where id = 'finance-a'$$, '23514', 'Entity identity is immutable', 'Finance typed ID is immutable');
select lives_ok($$update public.habits set description = 'updated' where id = 'habit-a'$$, 'Habit business fields remain editable');
select lives_ok($$update public.goals set description = 'updated' where id = 'goal-a'$$, 'Goal business fields remain editable');
select lives_ok($$update public.projects set description = 'updated' where id = 'project-a'$$, 'Project business fields remain editable');
select lives_ok($$update public.finance set description = 'updated' where id = 'finance-a'$$, 'Finance business fields remain editable');
select lives_ok($$update public.notes set title = 'updated' where id = 'note-a'$$, 'Note business fields remain editable');
select lives_ok($$update public.tasks set description = 'updated' where id = 'a-root'$$, 'Task business fields remain editable');
select throws_ok($$update public.habits set user_id = '41000000-0000-4000-8000-000000000002' where id = 'habit-a'$$, '23514', 'Entity identity is immutable', 'Habit user ownership is immutable');
select throws_ok($$delete from public.tasks where id = 'a-root'$$, '23503', 'Cannot delete entity referenced by a note', 'Referenced target cannot be deleted');

select throws_ok($$insert into public.projects (user_id, id, id_is_number, created_at, updated_at, name, description, status) values (auth.uid(), '1.0', true, now(), now(), 'Numeric alias', '', 'active')$$, '23514', null, 'Numeric alias 1.0 is rejected');
select throws_ok($$insert into public.projects (user_id, id, id_is_number, created_at, updated_at, name, description, status) values (auth.uid(), '-0', true, now(), now(), 'Negative zero', '', 'active')$$, '23514', null, 'Numeric negative zero is rejected');
select throws_ok($$insert into public.projects (user_id, id, id_is_number, created_at, updated_at, name, description, status) values (auth.uid(), '1e309', true, now(), now(), 'Infinity', '', 'active')$$, '23514', null, 'Numeric overflow is rejected');
select throws_ok($$insert into public.projects (user_id, id, id_is_number, created_at, updated_at, name, description, status) values (auth.uid(), '9007199254740993', true, now(), now(), 'Unsafe alias', '', 'active')$$, '23514', null, 'Numeric value that rounds to another JS ID is rejected');
select throws_ok($$insert into public.projects (user_id, id, id_is_number, created_at, updated_at, name, description, status) values (auth.uid(), U&'\00A0\2003', false, now(), now(), 'Whitespace ID', '', 'active')$$, '23514', null, 'Unicode whitespace-only IDs are rejected');
select throws_ok($$insert into public.projects (user_id, id, id_is_number, created_at, updated_at, name, description, status) values (auth.uid(), 'whitespace-name', false, now(), now(), U&'\00A0\2003', '', 'active')$$, '23514', null, 'Unicode whitespace-only names are rejected');
select throws_ok($$insert into public.finance (user_id, id, id_is_number, created_at, updated_at, type, amount_minor, currency, description, occurred_at) values (auth.uid(), 'whitespace-currency', false, now(), now(), 'expense', 1, U&'\00A0\2003', '', now())$$, '23514', null, 'Unicode whitespace-only currency is rejected');
select lives_ok($$insert into public.projects (user_id, id, id_is_number, created_at, updated_at, name, description, status) values (auth.uid(), '0.000001', true, now(), now(), 'Canonical decimal', '', 'active')$$, 'Canonical JavaScript decimal notation is accepted');
select lives_ok($$insert into public.projects (user_id, id, id_is_number, created_at, updated_at, name, description, status) values (auth.uid(), '1e-7', true, now(), now(), 'Canonical JavaScript exponent', '', 'active')$$, 'Canonical JavaScript exponent notation is accepted');
select ok(private.is_canonical_js_number_id('100000000000000000000'), '1e20 uses JavaScript fixed decimal rendering');
select ok(private.is_canonical_js_number_id('1e+21'), '1e21 uses JavaScript exponent rendering');
select ok(private.is_canonical_js_number_id('5e-324'), 'Smallest subnormal JavaScript number is canonical');

select lives_ok($$insert into public.tasks (user_id,id,id_is_number,created_at,updated_at,title,description,status,priority) values (auth.uid(),'1',true,now(),now(),'Numeric 1','', 'todo','low'),(auth.uid(),'1',false,now(),now(),'String 1','', 'todo','low')$$, 'Numeric 1 and string 1 remain distinct typed IDs');
select throws_ok($$insert into public.tasks (user_id,id,id_is_number,created_at,updated_at,title,description,status,priority,parent_task_id,parent_task_id_is_number) values (auth.uid(),'self-insert',false,now(),now(),'Self','', 'todo','low','self-insert',false)$$, '23514', 'new row for relation "tasks" violates check constraint "tasks_no_self_parent"', 'Self-cycle INSERT is rejected by named check constraint');
select lives_ok($$insert into public.tasks (user_id,id,id_is_number,created_at,updated_at,title,description,status,priority) values (auth.uid(),'insert-a',false,now(),now(),'A','', 'todo','low'),(auth.uid(),'insert-b',false,now(),now(),'B','', 'todo','low')$$, 'Valid multi-row tasks insert succeeds');
select throws_ok($$insert into public.tasks (user_id,id,id_is_number,created_at,updated_at,title,description,status,priority,parent_task_id,parent_task_id_is_number) values (auth.uid(),'ins-cycle-a',false,now(),now(),'A','', 'todo','low','ins-cycle-b',false),(auth.uid(),'ins-cycle-b',false,now(),now(),'B','', 'todo','low','ins-cycle-a',false)$$, '23514', 'Task dependency cycle is not allowed', 'Two-node multi-row INSERT cycle is rejected');
select throws_ok($$insert into public.tasks (user_id,id,id_is_number,created_at,updated_at,title,description,status,priority,parent_task_id,parent_task_id_is_number) values (auth.uid(),'ins3-a',false,now(),now(),'A','', 'todo','low','ins3-b',false),(auth.uid(),'ins3-b',false,now(),now(),'B','', 'todo','low','ins3-c',false),(auth.uid(),'ins3-c',false,now(),now(),'C','', 'todo','low','ins3-a',false)$$, '23514', 'Task dependency cycle is not allowed', 'Three-node multi-row INSERT cycle is rejected');

insert into public.tasks (user_id,id,id_is_number,created_at,updated_at,title,description,status,priority) values (auth.uid(),'txn-a',false,now(),now(),'A','', 'todo','low'),(auth.uid(),'txn-b',false,now(),now(),'B','', 'todo','low');
update public.tasks set parent_task_id='txn-a', parent_task_id_is_number=false where id='txn-b';
select throws_ok($$update public.tasks set parent_task_id='txn-b', parent_task_id_is_number=false where id='txn-a'$$, '23514', 'Task dependency cycle is not allowed', 'Cycle across multiple statements in transaction is rejected');

select throws_ok($$update public.tasks set parent_task_id = 'cycle-1', parent_task_id_is_number = false where id = 'cycle-1'$$, '23514', 'new row for relation "tasks" violates check constraint "tasks_no_self_parent"', 'Self-cycle UPDATE is rejected by named check constraint');
update public.tasks set parent_task_id = 'cycle-2', parent_task_id_is_number = false where id = 'cycle-1';
select throws_ok($$update public.tasks set parent_task_id = 'cycle-1', parent_task_id_is_number = false where id = 'cycle-2'$$, '23514', 'Task dependency cycle is not allowed', 'Two-node cycle is rejected');
update public.tasks set parent_task_id = null, parent_task_id_is_number = null where id = 'cycle-1';
update public.tasks set parent_task_id = 'cycle-1', parent_task_id_is_number = false where id = 'cycle-2';
update public.tasks set parent_task_id = 'cycle-2', parent_task_id_is_number = false where id = 'cycle-3';
select throws_ok($$update public.tasks set parent_task_id = 'cycle-3', parent_task_id_is_number = false where id = 'cycle-1'$$, '23514', 'Task dependency cycle is not allowed', 'Three-node cycle from update is rejected');

select set_config('request.jwt.claims', '{"sub":"41000000-0000-4000-8000-000000000002","role":"authenticated"}', true);
select is((select count(*)::integer from public.tasks), 1, 'User B can read their own task');
select lives_ok($$update public.tasks set title = 'Changed by B' where id = 'b-task'$$, 'User B can update their own task');
select lives_ok($$insert into public.notes (user_id, id, id_is_number, created_at, updated_at, title, content, tags, is_pinned, linked_entity_type, linked_entity_id, linked_entity_id_is_number) values (auth.uid(), 'note-b', false, now(), now(), '', '', '[]', false, 'tasks', 'b-task', false)$$, 'User B can link their own note');
select lives_ok($$update public.notes set title = 'Updated' where id = 'note-b'$$, 'User B can update their own note');
select lives_ok($$delete from public.notes where id = 'note-b'$$, 'User B can delete their own note');

reset role;
select lives_ok($$delete from auth.users where id = '41000000-0000-4000-8000-000000000001'$$, 'Supabase Auth user deletion cleans dependent collections');
select is((select count(*)::integer from public.tasks where user_id = '41000000-0000-4000-8000-000000000001'), 0, 'Account cleanup removes tasks');
select is((select count(*)::integer from public.habits where user_id = '41000000-0000-4000-8000-000000000001'), 0, 'Account cleanup removes habits');
select is((select count(*)::integer from public.goals where user_id = '41000000-0000-4000-8000-000000000001'), 0, 'Account cleanup removes goals');
select is((select count(*)::integer from public.notes where user_id = '41000000-0000-4000-8000-000000000001'), 0, 'Account cleanup removes notes');
select is((select count(*)::integer from public.finance where user_id = '41000000-0000-4000-8000-000000000001'), 0, 'Account cleanup removes finance');
select is((select count(*)::integer from public.projects where user_id = '41000000-0000-4000-8000-000000000001'), 0, 'Account cleanup removes projects');
select is((select count(*)::integer from public.tasks where user_id = '41000000-0000-4000-8000-000000000002'), 1, 'Account cleanup leaves another user data untouched');
select is((select count(*)::integer from auth.users where id = '41000000-0000-4000-8000-000000000001'), 0, 'Auth account row is deleted');

select * from finish();
rollback;
