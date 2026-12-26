-- Each agent in their own Twilio sub-account, and the Sole Proprietor path.
--
-- Sub-account: Twilio's preferred setup for a platform that registers its
-- customers ("ISV architecture #1"). Each agent's profiles, brand, campaign,
-- Messaging Service and number live in a sub-account of ours, so one agent's
-- bad traffic cannot get every agent's texting suspended, and one agent can be
-- suspended on their own. The SID is all that is stored: its auth token is
-- read from Twilio with our main credentials when it is needed, never kept.
--
-- Sole Proprietor (an agent with no EIN): Twilio texts the agent's own cell
-- once their brand is approved, and nothing goes further until they reply YES.
-- The number has to be a real mobile (not one bought from Twilio or any other
-- provider), and The Campaign Registry lets one mobile be used for only three
-- registrations ever, so the agent types it in themselves for this purpose.

alter table a2p_registrations
  add column subaccount_sid       text,
  add column mobile_phone         text,
  add column phone_code_sent_at   timestamptz,
  add column phone_confirmed_at   timestamptz;

-- The webhook checks a request's signature with the token of the account that
-- sent it, and looks the account up here first.
create index a2p_registrations_subaccount on a2p_registrations (subaccount_sid)
  where subaccount_sid is not null;

comment on column a2p_registrations.subaccount_sid is
  'The agent''s own Twilio sub-account (AC...). Its auth token is not stored; it is fetched with the main account''s credentials.';
comment on column a2p_registrations.mobile_phone is
  'Sole Proprietor only: the agent''s own mobile, E.164, that Twilio texts for confirmation. Typed by the agent; one mobile can be used for three registrations ever.';
comment on column a2p_registrations.phone_code_sent_at is
  'When the confirmation text was last sent to mobile_phone. Twilio sends the first when the brand is approved; it is valid for 24 hours.';
comment on column a2p_registrations.phone_confirmed_at is
  'When the agent replied YES and Twilio marked the brand VERIFIED. The campaign is created only after this.';
