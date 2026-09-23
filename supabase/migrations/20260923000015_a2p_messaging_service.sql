-- The sending identity a registration produces.
--
-- A2P is per legal entity, and every client here is their own: one WFG agent
-- is one business, one brand, one campaign, and one messaging service with its
-- own numbers. A single deployment-wide TWILIO_MESSAGING_SERVICE_SID would
-- send every client's traffic down one registration — which is both the wrong
-- sender on the recipient's phone and a compliance problem, because the
-- campaign a carrier approved describes one business's programme.
--
-- So the identifiers a carrier hands back live per registration, next to the
-- brand and campaign they belong to.
alter table a2p_registrations
  -- The Messaging Service the campaign is attached to. Sending goes through
  -- it rather than a bare number: it is what carries the campaign, and it is
  -- what lets numbers be added or swapped without re-registering.
  add column messaging_service_sid text,

  -- The TrustHub customer profile the brand was built from. Creating one
  -- involves business verification and document upload, which is not driven
  -- from here — see TwilioProvider. Stored so a brand can be rebuilt against
  -- the same verified profile without starting the verification again.
  add column customer_profile_sid text;

comment on column a2p_registrations.messaging_service_sid is
  'Per client, never shared. One approved campaign describes one business''s programme, and one sender appears on the recipient''s phone.';
comment on column a2p_registrations.customer_profile_sid is
  'The verified TrustHub profile behind the brand. Verification is not automated; this is what a re-attempt reuses.';
