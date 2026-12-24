# garage-api: REST + socket.io backend for profiles and UPI contributions

Express 5 + TypeScript (Node ESM) + socket.io + raw PostgreSQL (`pg`, no ORM)
+ Razorpay (**test mode only**). One process serves the REST API and the
socket.io channel on the same port (4000). The Next.js app in `../web` is
frontend only.

```
Browser ──REST (cookie)──────────► garage-api ──SQL──► PostgreSQL
   ▲                                 ▲     │
   └──socket.io "contribution:updated"     └──► Razorpay Orders API
                                     │
Razorpay ──signed webhook (HMAC)─────┘   the ONLY way a payment becomes SUCCEEDED
```

The webhook stays the source of truth: Razorpay can't talk to socket.io, and
the browser can't be trusted to report its own payment. socket.io only
replaces the spec's "poll every 2 s" with an instant push after the database
commit.

## REST endpoints

| Method | Path | Auth | Status |
|---|---|---|---|
| GET | `/api/health` | none | working (DB check) |
| GET | `/api/auth/google` | none | working (redirect, state + PKCE) |
| GET | `/api/auth/google/callback` | none | working (needs real Google keys) |
| GET | `/api/auth/session` | cookie | working |
| POST | `/api/auth/logout` | cookie | working (also closes that session's sockets) |
| POST | `/api/users/profile` | signed in | done: upsert on Google id, links the open socket to the user room |
| GET | `/api/users/me` | profile | done: profile + last 50 contributions |
| GET | `/api/artifacts` | none | done: the three artifacts in ring order, with stored `fundingRaisedPaise` / `highestContributionPaise` (amount only) |
| GET | `/api/artifacts/:slug` | none | done: one artifact (404 if unknown) |
| GET | `/api/contributions/feed` | none | done: SUCCEEDED only, name/avatar/amount/time, cursor paging (`?limit=&before=`) |
| POST | `/api/payments/orders` | profile | validation working, order = step 4 (spec name: `create-order`) |
| POST | `/api/webhooks/razorpay` | HMAC signature | signature check working, handling = step 4 |

socket.io event (server to client): `contribution:updated` `{ contributionId, razorpayOrderId, status, amountPaise, failureReason, updatedAt }`.

## Run locally (PowerShell)

```powershell
docker compose --profile web up -d postgres    # from the repo root
cd api
Copy-Item .env.example .env                    # fill in values in VS Code; never paste them in chat
npm install
npm run migrate
npm run dev                                    # http://localhost:4000/api/health
npm test                                       # 69 tests, no database or network needed

# Optional: database tests (src/db.test.ts) against a separate, disposable database
docker compose exec postgres createdb -U garage payments_test   # once, from the repo root
Copy-Item .env.test.example .env.test
npm test                                       # 86 tests; rebuilds the *_test schema each run, refuses other names
```

## Security choices

- Session = HttpOnly, SameSite=Lax cookie; sessions stored in Postgres; id regenerated at login.
- CORS: only `WEB_ORIGIN`, with credentials. Mutating requests must be JSON (415 otherwise).
- socket.io handshake authenticated by the same session cookie; rooms per user and per session.
- Webhook: raw body, HMAC-SHA256, constant-time compare, mounted before any body parser.
- Logs redact cookies, `Authorization` and `X-Razorpay-Signature`.
