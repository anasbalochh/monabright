-- Covering indexes for foreign keys.
--
-- The initial migration indexes every org_id, because policy columns are the
-- usual cause of slow queries under RLS. The same argument applies to foreign
-- keys and was missed: an unindexed FK makes every cascading delete scan the
-- child table once per parent row.
--
-- That matters here specifically because orgs cascades to almost everything.
-- Deleting one org would seq-scan each of these tables, and the same missing
-- index slows the ordinary join it exists to support.

create index on build_plans (diagnosis_id);
create index on diagnoses (agent_run_id);
create index on enrollments (contact_id);
create index on opportunities (contact_id);
create index on opportunities (pipeline_id);
create index on opportunities (stage_id);
