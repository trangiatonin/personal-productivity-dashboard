insert into auth.users (id, aud, role, email, encrypted_password)
values ('42000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'legacy-upgrade@example.invalid', '');

insert into public.projects (user_id,id,id_is_number,created_at,updated_at,name,description,status)
values
 ('42000000-0000-4000-8000-000000000001','1.0',true,now(),now(),'Numeric alias','','active'),
 ('42000000-0000-4000-8000-000000000001','-0',true,now(),now(),'Negative zero','','active'),
 ('42000000-0000-4000-8000-000000000001','legacy-space',false,now(),now(),U&'\00A0\2003','','active');

insert into public.tasks (user_id,id,id_is_number,created_at,updated_at,title,description,status,priority,parent_task_id,parent_task_id_is_number)
values
 ('42000000-0000-4000-8000-000000000001','legacy-cycle-a',false,now(),now(),'A','','todo','low','legacy-cycle-b',false),
 ('42000000-0000-4000-8000-000000000001','legacy-cycle-b',false,now(),now(),'B','','todo','low','legacy-cycle-a',false);

-- Preserve a parent reference on a row that will violate a NOT VALID CHECK
-- added by the next migration. The Auth-delete runtime regression observes
-- whether cleanup's parent=NULL UPDATE rechecks that legacy constraint.
insert into public.tasks (user_id,id,id_is_number,created_at,updated_at,title,description,status,priority,parent_task_id,parent_task_id_is_number)
values
 ('42000000-0000-4000-8000-000000000001','legacy-auth-parent',false,now(),now(),'Auth parent','','todo','low',null,null),
 ('42000000-0000-4000-8000-000000000001','1.0',true,now(),now(),'Legacy invalid numeric child','','todo','low','legacy-auth-parent',false);

-- Simulate rows left by legacy bulk import/replication paths that bypassed
-- the original polymorphic trigger before the corrective migration existed.
set session_replication_role = replica;
insert into public.notes (user_id,id,id_is_number,created_at,updated_at,title,content,tags,is_pinned,linked_entity_type,linked_entity_id,linked_entity_id_is_number)
values ('42000000-0000-4000-8000-000000000001','legacy-note',false,now(),now(),'','','[""]'::jsonb,false,'tasks','missing-task',false);
set session_replication_role = origin;
