-- 002: webhook delivery log, for deduplication.
-- Razorpay delivers webhooks "at least once": the same event can arrive
-- several times. Each delivery carries an X-Razorpay-Event-Id header. The
-- webhook handler INSERTs it here inside the same transaction as the ledger
-- update; a duplicate hits the primary key and is acknowledged without being
-- applied twice. (The row lock on contributions is a second line of defence.)
-- We store only identifiers, not the payload: the payload holds the payer's
-- full UPI ID, which we don't want to keep.

CREATE TABLE webhook_events (
  event_id          VARCHAR(100) PRIMARY KEY,
  event_type        VARCHAR(100) NOT NULL,
  razorpay_order_id VARCHAR(100),
  received_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_webhook_events_order ON webhook_events (razorpay_order_id);
