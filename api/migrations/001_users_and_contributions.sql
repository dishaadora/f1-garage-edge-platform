-- 001: users and the contributions ledger.
-- Based on the spec, with three deliberate changes (see web/README.md):
--   1. razorpay_order_id is NULLABLE: we insert the PENDING row first (claiming
--      the idempotency key), then create the Razorpay order and fill it in.
--   2. amount bounds match the API validation: Rs 10 to Rs 1,00,000.
--   3. currency is constrained to INR, since that is all we accept.
-- Run by scripts/migrate.ts inside one transaction, exactly once.

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE users (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  oauth_provider          VARCHAR(50)  NOT NULL,
  oauth_subject_id        VARCHAR(255) NOT NULL,
  email                   VARCHAR(255) NOT NULL UNIQUE,
  name                    VARCHAR(100) NOT NULL,
  avatar_url              TEXT,
  total_contributed_paise BIGINT NOT NULL DEFAULT 0 CHECK (total_contributed_paise >= 0),
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (oauth_provider, oauth_subject_id)
);

CREATE TYPE contribution_status AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED');

CREATE TABLE contributions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  amount_paise        BIGINT NOT NULL CHECK (amount_paise BETWEEN 1000 AND 10000000),
  currency            VARCHAR(3) NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  status              contribution_status NOT NULL DEFAULT 'PENDING',
  razorpay_order_id   VARCHAR(100) UNIQUE,
  razorpay_payment_id VARCHAR(100) UNIQUE,
  upi_vpa             VARCHAR(255),          -- stored MASKED only (e.g. ab***@okhdfc)
  idempotency_key     UUID NOT NULL UNIQUE,
  failure_reason      TEXT,
  metadata            JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_contributions_user_id ON contributions (user_id);
CREATE INDEX idx_contributions_status_created_at ON contributions (status, created_at DESC);
