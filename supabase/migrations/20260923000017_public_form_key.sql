-- The public address of a form the build created.
--
-- `form.create` has always written a `forms` row, and the page a lead actually
-- lands on has always been served from somewhere else: a key generated at
-- publish time and held in a Map in the web server, pointing at a session.
-- So the row was real and unreachable, and the URL was reachable and
-- temporary — it stopped working when the session expired, which for a client
-- means the link on their business card quietly dies.
--
-- The key moves onto the row. Same shape of fix as the board: the build wrote
-- something real, and nothing read it back.
alter table forms
  add column public_key text;

-- Globally unique, not per org. This is a public URL — /f/<key> — and two orgs
-- sharing a key would serve one client's form to the other's leads.
create unique index forms_public_key_uidx on forms (public_key) where public_key is not null;

comment on column forms.public_key is
  'The /f/<key> address. Globally unique because the URL is public: a key shared across two orgs would serve one client''s form to another''s leads.';
