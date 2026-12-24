-- 003: login sessions, stored by connect-pg-simple.
-- Why Postgres and not in memory: sessions survive an API restart, and a
-- second API replica sees the same sessions. Column names are fixed by
-- connect-pg-simple; the table name is configured in src/auth/session.ts.

CREATE TABLE sessions (
  sid    VARCHAR      NOT NULL PRIMARY KEY,
  sess   JSON         NOT NULL,
  expire TIMESTAMP(6) NOT NULL
);

CREATE INDEX idx_sessions_expire ON sessions (expire);
