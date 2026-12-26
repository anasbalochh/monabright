-- Carrier registration, the rest of the way.
--
-- Twilio's brand needs two different Trust Hub bundles: the business's
-- Customer Profile (already stored) and its A2P profile (new here). Sending
-- one SID as both is a rejection.
--
-- And each agent gets their own number on their own Messaging Service, bought
-- once their campaign is approved. The SID is recorded the moment it is
-- bought, before it is put on the service: a number is billed monthly, and a
-- retry that bought a second one would be a second bill for nothing.
-- `number_attached_at` is when it went on the service, which is the moment
-- the business may send.

alter table a2p_registrations
  add column a2p_profile_sid    text,
  add column phone_number_sid   text,
  add column phone_number       text,
  add column number_attached_at timestamptz;

comment on column a2p_registrations.a2p_profile_sid is
  'Twilio Trust Hub A2P profile (TrustProduct) bundle SID. Different from customer_profile_sid; a brand needs both.';
comment on column a2p_registrations.phone_number_sid is
  'The agent''s own number (PN...), recorded as soon as it is bought so a retry never buys another.';
comment on column a2p_registrations.number_attached_at is
  'When the number was put on the agent''s Messaging Service. Sending is allowed only after this.';
