-- The wording beside the second consent box.
--
-- The lead form has two boxes, one for marketing and one for messages about
-- the lead's own enquiry and appointments, but only the marketing wording was
-- kept. The form showed that one paragraph under both boxes, and every consent
-- row, of either kind, recorded it as the text shown. A carrier reviewing a
-- campaign checks that each box says what it covers, so each box now carries
-- its own wording, and a transactional consent records the transactional text.
--
-- Nullable: consent rows written before this keep working, and a form without
-- it falls back to the same compliant wording code writes for new ones.

alter table forms add column if not exists transactional_text text;

comment on column forms.transactional_text is
  'Consent wording beside the transactional box (appointments, the lead''s own enquiry). Only on the org''s consent row (slug = consent); consent_text holds the marketing wording.';
