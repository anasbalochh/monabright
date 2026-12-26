-- The agent's own consent to text alerts.
--
-- Alerts to an agent's phone ("a lead replied", appointment alerts) are texts
-- Monabright AI sends to its own users, under Monabright AI's own carrier
-- campaign. Carriers expect a recorded opt-in for those too, with the wording
-- the person agreed to. The phone used to come from the build alone; an alert
-- now goes only once the agent has ticked the box in the app.

alter table notification_settings add column if not exists consent_at timestamptz;
alter table notification_settings add column if not exists consent_text text;

comment on column notification_settings.consent_at is
  'When the agent ticked the text-alert consent box in the app. No alert is sent while this is null.';
comment on column notification_settings.consent_text is
  'The exact wording the agent agreed to.';
