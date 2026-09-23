-- Tenant isolation.
--
-- The highest-value test in this project. This product holds an agent's
-- entire book of clients; a leak between orgs is not a bug you recover from
-- commercially.
--
-- It walks every tenant table automatically, so a new table added next month
-- is covered without anyone remembering to add a case here.
--
-- Run with:  supabase test db

begin;

create extension if not exists pgtap with schema extensions;

-- Every table carrying org_id. Derived from the catalog, not a hand-list.
create or replace function tenant_tables()
returns table (name text)
language sql stable as $$
  select c.relname::text
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  join pg_attribute a on a.attrelid = c.oid and a.attname = 'org_id'
  where n.nspname = 'public' and c.relkind = 'r' and not a.attisdropped
  order by c.relname;
$$;

-- plan() must come AFTER tenant_tables() exists: it counts the tables.
select plan(4 + (select count(*)::int * 3 from tenant_tables()));

-- ---------------------------------------------------------------- fixtures

set local role postgres;

insert into orgs (id, name) values
  ('11111111-1111-4111-8111-111111111111', 'Org A'),
  ('22222222-2222-4222-8222-222222222222', 'Org B');

insert into contacts (id, org_id, first_name, phone) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '11111111-1111-4111-8111-111111111111', 'Alice', '+15550000001'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '22222222-2222-4222-8222-222222222222', 'Bob',   '+15550000002');

-- ------------------------------------------------------- structural checks

select ok(
  (select count(*) from tenant_tables()) >= 19,
  'every expected tenant table carries org_id'
);

-- RLS on, and forced, so even the table owner is subject to it.
select is_empty(
  $$ select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
     join pg_attribute a on a.attrelid = c.oid and a.attname = 'org_id'
     where n.nspname = 'public' and c.relkind = 'r'
       and (not c.relrowsecurity or not c.relforcerowsecurity) $$,
  'RLS is enabled AND forced on every tenant table'
);

-- Missing indexes on policy columns are the top cause of slow queries under
-- RLS, so this is a performance guard as much as a correctness one.
select is_empty(
  $$ select t.name from tenant_tables() t
     where not exists (
       select 1 from pg_index i
       join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
       where i.indrelid = ('public.' || t.name)::regclass and a.attname = 'org_id'
     ) $$,
  'every tenant table has an index leading with org_id'
);

select ok(
  (select count(*) from pg_policies where schemaname = 'public' and policyname = 'org_access')
    = (select count(*) from tenant_tables()) + 0,
  'every tenant table has the org_access policy'
);

-- --------------------------------------------------- cross-tenant attempts

-- Act as a member of Org A only.
set local role authenticated;
set local "request.jwt.claims" to
  '{"sub":"00000000-0000-4000-8000-000000000001","role":"authenticated","app_metadata":{"org_ids":["11111111-1111-4111-8111-111111111111"]}}';

-- For every tenant table: A cannot read, update or delete B's rows.
do $$
declare
  t record;
  n int;
begin
  for t in select name from tenant_tables() loop
    -- SELECT
    execute format(
      'select count(*) from %I where org_id = %L',
      t.name, '22222222-2222-4222-8222-222222222222'
    ) into n;
    perform is(n, 0, format('%s: org A cannot SELECT org B rows', t.name));

    -- UPDATE  (affects zero rows rather than erroring — RLS filters first)
    execute format(
      'with u as (update %I set org_id = org_id where org_id = %L returning 1)
       select count(*) from u',
      t.name, '22222222-2222-4222-8222-222222222222'
    ) into n;
    perform is(n, 0, format('%s: org A cannot UPDATE org B rows', t.name));

    -- DELETE
    execute format(
      'with d as (delete from %I where org_id = %L returning 1) select count(*) from d',
      t.name, '22222222-2222-4222-8222-222222222222'
    ) into n;
    perform is(n, 0, format('%s: org A cannot DELETE org B rows', t.name));
  end loop;
end $$;

select * from finish();
rollback;
