-- The WFG back office is not read any more.
--
-- The client decided on 14 December 2026 that this product does not pull
-- numbers from the WFG portal: an agent types their own into their dashboard.
-- The code that filled these two tables is gone. Both were empty in production
-- when this was written (0 rows each on 18 December 2026).
--
-- wfg_sessions held an agent's signed-in portal session, so it is dropped
-- rather than left: a table for credentials nothing uses should not exist.

drop table if exists wfg_sessions;
drop table if exists page_maps;
