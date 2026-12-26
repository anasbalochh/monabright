-- Low Volume Standard: the carrier registration for a business with an EIN
-- that sends a few thousand texts a day, which is most agencies.
--
-- There were three tiers, and this one sat between them: a sole proprietor's
-- 3,000 segments a day is too few for it, and standard's 200,000 is far more
-- than the carriers allow it (about 6,000 a day, 2,000 of them to T-Mobile).
-- The send gate's caps for it live in packages/shared/src/messaging.ts.

alter type app.brand_tier add value if not exists 'low_volume_standard' before 'standard';
