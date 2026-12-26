-- What happened to a text after it was sent, and finding a message by the
-- carrier's id.
--
-- Twilio reports each text as delivered, undelivered or failed through a
-- status callback. That goes in its own columns rather than in `status`,
-- because `status` is what the daily segment cap counts (sms_segments_since):
-- a text that was sent counts against the cap whatever happened to it after.
--
-- Replies and status callbacks both arrive carrying Twilio's message id, so
-- provider_id is indexed for the lookup.

alter table messages add column if not exists delivery_status text;
alter table messages add column if not exists delivery_error text;

create index if not exists messages_provider_id_idx on messages (provider_id) where provider_id is not null;

comment on column messages.delivery_status is
  'From Twilio''s status callback: queued, sent, delivered, undelivered, failed. Null until the first callback.';
comment on column messages.delivery_error is
  'Twilio''s error code when a text was not delivered, as "Twilio 30007".';
