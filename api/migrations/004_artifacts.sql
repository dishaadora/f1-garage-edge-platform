-- 004: the three artifacts people fund, and which artifact each contribution is for.
--
-- Funding totals are STORED on the artifact row (not calculated on read), and
-- only ever go up: there are no refunds, so SUCCEEDED is a final status. The
-- step-4 webhook handler adds each successful payment in the same transaction
-- that marks it SUCCEEDED, with one atomic UPDATE:
--   funding_raised_paise       = funding_raised_paise + amount
--   highest_contribution_paise = GREATEST(highest_contribution_paise, amount)
-- so two payments landing at once can't overwrite each other's addition.

CREATE TABLE artifacts (
  id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug                       VARCHAR(60)  NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name                       VARCHAR(100) NOT NULL,
  description                TEXT         NOT NULL,
  -- Path under the frontend's public/ folder, e.g. /artifacts/macbook-pro.svg
  image_path                 TEXT         NOT NULL,
  image_alt                  TEXT         NOT NULL,           -- describes the image for screen readers
  tags                       TEXT[]       NOT NULL DEFAULT '{}',
  display_order              SMALLINT     NOT NULL UNIQUE,    -- left-to-right order in the spotlight
  funding_raised_paise       BIGINT       NOT NULL DEFAULT 0 CHECK (funding_raised_paise >= 0),
  highest_contribution_paise BIGINT       NOT NULL DEFAULT 0 CHECK (highest_contribution_paise >= 0),
  created_at                 TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at                 TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  -- One contribution can never be more than the total raised.
  CHECK (highest_contribution_paise <= funding_raised_paise)
);

INSERT INTO artifacts (slug, name, description, image_path, image_alt, tags, display_order) VALUES
  ('macbook-pro',
   'MacBook Pro',
   'A laptop for building and running this project: Docker, kind clusters and data pipelines all at once.',
   '/artifacts/macbook-pro.svg',
   'Illustration of an open silver laptop',
   ARRAY['laptop', 'tech', 'workstation'],
   1),
  ('williams-racing-jacket',
   'F1 ROKiT Williams Racing Jacket',
   'A Williams Racing team jacket, for race weekends and garage days.',
   '/artifacts/williams-racing-jacket.svg',
   'Illustration of a navy blue racing team jacket',
   ARRAY['apparel', 'f1', 'merchandise'],
   2),
  ('winter-cool-skateboard',
   'Winter Cool Skateboard',
   'A cruiser skateboard with a winter-themed deck, for getting around campus.',
   '/artifacts/winter-cool-skateboard.svg',
   'Illustration of a skateboard with an icy blue snowflake deck',
   ARRAY['skateboard', 'outdoors', 'winter'],
   3);

-- Every contribution funds exactly one artifact. NOT NULL works here because
-- no payments exist yet; on a table with rows this would need a backfill first.
ALTER TABLE contributions
  ADD COLUMN artifact_id UUID NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT;

CREATE INDEX idx_contributions_artifact_id ON contributions (artifact_id);
