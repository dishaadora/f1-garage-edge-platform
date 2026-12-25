// Integration tests against a real PostgreSQL (fakes can't catch SQL mistakes).
//
// Skipped unless TEST_DATABASE_URL is set (see .env.test.example), so
// `npm test` still passes with Docker off. Every test starts from empty
// tables, so the database name must end in _test: this suite must never be
// able to wipe the development database.
import { createHmac, randomUUID } from "node:crypto";
import { io as connect, type Socket } from "socket.io-client";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getArtifactIdBySlug, recordArtifactFunding } from "./artifacts/repository.js";
import { createPool, withTransaction, type Pool } from "./db.js";
import { createLogger } from "./logger.js";
import { runMigrations } from "./migrations.js";
import type { ContributionUpdate } from "./payments/events.js";
import type { CreateOrderInput, GatewayPayment, PaymentGateway } from "./payments/gateway.js";
import { reconcilePendingContributions } from "./payments/reconcile.js";
import { verifyHmacSha256Hex } from "./payments/signature.js";
import { WEBHOOK_SECRET, login, startTestServer, type TestServer } from "./test-helpers.js";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

/**
 * A scriptable stand-in for Razorpay: records every order request, can be
 * told to fail or be slow, and answers fetchOrderPayments from a map the
 * test fills in (for reconciliation).
 */
class FakeRazorpay implements PaymentGateway {
  readonly name = "fake-razorpay";
  orderRequests: CreateOrderInput[] = [];
  failNextOrder = false;
  orderDelayMs = 0;
  payments = new Map<string, GatewayPayment[]>();
  fetchFailsFor = new Set<string>();

  reset(): void {
    this.orderRequests = [];
    this.failNextOrder = false;
    this.orderDelayMs = 0;
    this.payments.clear();
    this.fetchFailsFor.clear();
  }
  async createOrder(input: CreateOrderInput) {
    this.orderRequests.push(input);
    if (this.orderDelayMs) await new Promise((r) => setTimeout(r, this.orderDelayMs));
    if (this.failNextOrder) {
      this.failNextOrder = false;
      throw new Error("razorpay is down (fake)");
    }
    return { id: `order_${randomUUID().replaceAll("-", "").slice(0, 14)}`, amountPaise: input.amountPaise, currency: "INR" as const };
  }
  verifyWebhookSignature(raw: Buffer, sig: string | null) {
    return verifyHmacSha256Hex(raw, sig, WEBHOOK_SECRET);
  }
  async fetchOrderPayments(orderId: string) {
    if (this.fetchFailsFor.has(orderId)) throw new Error("razorpay timeout (fake)");
    return this.payments.get(orderId) ?? [];
  }
}

describe.skipIf(!TEST_DATABASE_URL)("with a real database", () => {
  let pool: Pool;
  let t: TestServer;
  const gateway = new FakeRazorpay();

  beforeAll(async () => {
    const dbName = new URL(TEST_DATABASE_URL!).pathname.slice(1);
    if (!dbName.endsWith("_test")) {
      throw new Error(`refusing to run: database "${dbName}" does not end in _test and would be wiped`);
    }
    pool = createPool(TEST_DATABASE_URL!);
    // Rebuild from nothing every run: this also proves every migration applies
    // to an empty database, in order.
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await runMigrations(TEST_DATABASE_URL!);
    t = await startTestServer({ pool, gateway });
  });

  beforeEach(async () => {
    // artifacts keeps its three seeded rows (from migration 004); only the totals reset.
    await pool.query("TRUNCATE contributions, users, webhook_events CASCADE");
    await pool.query("UPDATE artifacts SET funding_raised_paise = 0, highest_contribution_paise = 0");
    gateway.reset();
    t.sent.length = 0;
  });

  afterAll(async () => {
    await t?.close();
    await pool?.end();
  });

  // A signed-in Google user who hasn't onboarded yet. Each gets its own Google id.
  const newGoogleUser = (overrides: { email?: string; avatarUrl?: string | null } = {}) => {
    const subject = `google-${randomUUID()}`;
    return login(t.url, null, {
      subject,
      email: overrides.email ?? `${subject}@example.com`,
      name: "Google Name",
      avatarUrl: overrides.avatarUrl === undefined ? "https://lh3.example.com/me.png" : overrides.avatarUrl,
    });
  };

  const onboard = (cookie: string, body: object) =>
    request(t.url).post("/api/users/profile").set("cookie", cookie).send(body);

  async function insertContribution(
    userId: string,
    c: { amountPaise: number; status: string; createdAt: string; upiVpa?: string; artifact?: string },
  ): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO contributions (user_id, artifact_id, amount_paise, status, idempotency_key, upi_vpa, created_at)
       VALUES ($1, (SELECT id FROM artifacts WHERE slug = $2), $3, $4, $5, $6, $7) RETURNING id`,
      [userId, c.artifact ?? "macbook-pro", c.amountPaise, c.status, randomUUID(), c.upiVpa ?? null, c.createdAt],
    );
    return rows[0]!.id;
  }

  it("health reports the database reachable with all migrations applied", async () => {
    const res = await request(t.url).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.body.migrationsApplied).toBe(6);
  });

  describe("POST /api/users/profile (onboarding)", () => {
    it("creates the user, trims the name, keeps the Google avatar, and completes onboarding", async () => {
      const cookie = await newGoogleUser();
      const res = await onboard(cookie, { name: "  Dora  " });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        name: "Dora",
        avatarUrl: "https://lh3.example.com/me.png",
        totalContributedPaise: 0,
      });

      const session = await request(t.url).get("/api/auth/session").set("cookie", cookie);
      expect(session.body).toMatchObject({ signedIn: true, needsOnboarding: false, user: { id: res.body.id, name: "Dora" } });
    });

    it("never creates two users for one Google account, even when two tabs submit at once", async () => {
      const cookie = await newGoogleUser();
      const [a, b] = await Promise.all([onboard(cookie, { name: "Tab One" }), onboard(cookie, { name: "Tab Two" })]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(a.body.id).toBe(b.body.id);
      const { rows } = await pool.query("SELECT count(*)::int AS n FROM users");
      expect(rows[0].n).toBe(1);
    });

    it("updates the name later without changing the user id", async () => {
      const cookie = await newGoogleUser();
      const first = await onboard(cookie, { name: "First Name" });
      const second = await onboard(cookie, { name: "Second Name", avatarUrl: "https://example.com/new.png" });
      expect(second.body).toMatchObject({ id: first.body.id, name: "Second Name", avatarUrl: "https://example.com/new.png" });
    });

    it("refuses an email already linked to a different Google account (409)", async () => {
      await onboard(await newGoogleUser({ email: "same@example.com" }), { name: "Owner" });
      const res = await onboard(await newGoogleUser({ email: "same@example.com" }), { name: "Someone Else" });
      expect(res.status).toBe(409);
    });

    it("links the already-open socket, so live updates arrive without reconnecting", async () => {
      const cookie = await newGoogleUser();
      const socket: Socket = connect(t.url, { transports: ["websocket"], reconnection: false, extraHeaders: { cookie } });
      try {
        await new Promise<void>((resolve, reject) => {
          if (socket.connected) return resolve();
          socket.once("connect", () => resolve());
          socket.once("connect_error", reject);
        });
        const { body: profile } = await onboard(cookie, { name: "Live Fan" });

        const update: ContributionUpdate = {
          contributionId: randomUUID(),
          razorpayOrderId: "order_live",
          status: "SUCCEEDED",
          amountPaise: 10_000,
          failureReason: null,
          updatedAt: new Date().toISOString(),
        };
        const got = new Promise<ContributionUpdate>((resolve) => socket.once("contribution:updated", resolve));
        t.realtime.contributionUpdated(profile.id, update);
        expect(await got).toEqual(update);
      } finally {
        socket.disconnect();
      }
    });
  });

  describe("GET /api/users/me", () => {
    it("returns the profile and only this user's contributions, newest first", async () => {
      const cookie = await newGoogleUser();
      const { body: me } = await onboard(cookie, { name: "History Fan" });
      const { body: other } = await onboard(await newGoogleUser(), { name: "Other Fan" });

      await insertContribution(me.id, { amountPaise: 10_000, status: "SUCCEEDED", createdAt: "2026-12-01T10:00:00Z", upiVpa: "do***@okhdfc" });
      await insertContribution(me.id, { amountPaise: 25_050, status: "FAILED", createdAt: "2026-12-02T10:00:00Z" });
      await insertContribution(other.id, { amountPaise: 99_900, status: "SUCCEEDED", createdAt: "2026-12-03T10:00:00Z" });

      const res = await request(t.url).get("/api/users/me").set("cookie", cookie);
      expect(res.status).toBe(200);
      expect(res.body.profile).toMatchObject({ id: me.id, name: "History Fan" });
      expect(res.body.contributions.map((c: { amountPaise: number; status: string }) => [c.amountPaise, c.status])).toEqual([
        [25_050, "FAILED"],
        [10_000, "SUCCEEDED"],
      ]);
      expect(res.body.contributions[1]).toMatchObject({ upiVpa: "do***@okhdfc", artifactSlug: "macbook-pro", artifactName: "MacBook Pro ProLED XDR" });
    });

    it("returns 404 if the user row has gone (stale session)", async () => {
      const cookie = await newGoogleUser();
      await onboard(cookie, { name: "Gone Fan" });
      await pool.query("DELETE FROM users");
      expect((await request(t.url).get("/api/users/me").set("cookie", cookie)).status).toBe(404);
    });
  });

  describe("GET /api/contributions/feed (public)", () => {
    it("lists only SUCCEEDED contributions and never exposes email, UPI ID or ids", async () => {
      const { body: fan } = await onboard(await newGoogleUser({ email: "private@example.com" }), { name: "Feed Fan" });
      await insertContribution(fan.id, {
        amountPaise: 50_000,
        status: "SUCCEEDED",
        createdAt: "2026-12-01T10:00:00Z",
        upiVpa: "pr***@okaxis",
        artifact: "mercedes-petronas-jacket",
      });
      for (const status of ["PENDING", "FAILED", "REFUNDED"]) {
        await insertContribution(fan.id, { amountPaise: 10_000, status, createdAt: "2026-12-02T10:00:00Z" });
      }

      const res = await request(t.url).get("/api/contributions/feed"); // no cookie: public
      expect(res.status).toBe(200);
      expect(res.body.items).toEqual([
        {
          name: "Feed Fan",
          avatarUrl: "https://lh3.example.com/me.png",
          artifactSlug: "mercedes-petronas-jacket",
          artifactName: "Mercedes Petronas Jacket",
          amountPaise: 50_000,
          createdAt: "2026-12-01T10:00:00.000Z",
        },
      ]);
      expect(res.body.nextCursor).toBeNull();
      expect(JSON.stringify(res.body)).not.toMatch(/private@example\.com|okaxis|"id"/);
    });

    it("pages through every row exactly once, including rows with identical timestamps", async () => {
      const { body: fan } = await onboard(await newGoogleUser(), { name: "Pager" });
      // Seven rows; three share one timestamp (to the microsecond), so the id tie-break matters.
      const times = [
        "2026-12-01T10:00:00.000001Z",
        "2026-12-01T10:00:00.000002Z",
        "2026-12-01T10:00:00.000002Z",
        "2026-12-01T10:00:00.000002Z",
        "2026-12-01T10:00:00.000003Z",
        "2026-12-02T10:00:00Z",
        "2026-12-03T10:00:00Z",
      ];
      for (const [i, createdAt] of times.entries()) {
        await insertContribution(fan.id, { amountPaise: 1_000 + i, status: "SUCCEEDED", createdAt });
      }

      const seen: number[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const res = await request(t.url).get(`/api/contributions/feed?limit=2${cursor ? `&before=${cursor}` : ""}`);
        expect(res.status).toBe(200);
        seen.push(...res.body.items.map((i: { amountPaise: number }) => i.amountPaise));
        cursor = res.body.nextCursor;
        pages++;
      } while (cursor && pages < 10);

      expect(pages).toBe(4); // 2 + 2 + 2 + 1
      expect([...seen].sort()).toEqual([1000, 1001, 1002, 1003, 1004, 1005, 1006]);
      expect(new Set(seen).size).toBe(7);
      // Newest first: the three later timestamps come out in order.
      expect(seen.slice(0, 3)).toEqual([1006, 1005, 1004]);
    });
  });
  describe("artifacts", () => {
    it("lists the three seeded artifacts in ring order, totals starting at zero (public)", async () => {
      const res = await request(t.url).get("/api/artifacts");
      expect(res.status).toBe(200);
      expect(res.body.items.map((a: { slug: string }) => a.slug)).toEqual([
        "macbook-pro",
        "mercedes-petronas-jacket",
        "graffiti-skateboard",
      ]);
      expect(res.body.items[0]).toMatchObject({
        name: "MacBook Pro ProLED XDR",
        imagePath: "/artifacts/macbookpro-proled-xdr.svg",
        tags: ["laptop", "tech", "workstation"],
        fundingRaisedPaise: 0,
        highestContributionPaise: 0,
      });
      expect(res.body.items[0].imageAlt).toBe("Open laptop");
      expect(JSON.stringify(res.body)).not.toMatch(/"id"/);
    });

    it("returns one artifact by slug, and 404 for unknown or malformed slugs", async () => {
      const res = await request(t.url).get("/api/artifacts/graffiti-skateboard");
      expect(res.status).toBe(200);
      expect(res.body.name).toBe("Graffiti Skateboard");
      for (const slug of ["no-such-thing", "Bad_Slug", "x".repeat(61)]) {
        expect((await request(t.url).get(`/api/artifacts/${slug}`)).status, slug).toBe(404);
      }
    });

    it("adds each payment to the stored totals and keeps the highest single amount", async () => {
      const id = (await getArtifactIdBySlug(pool, "macbook-pro"))!;
      for (const amount of [50_000, 250_000, 10_000]) await recordArtifactFunding(pool, id, amount);
      const { body } = await request(t.url).get("/api/artifacts/macbook-pro");
      expect(body).toMatchObject({ fundingRaisedPaise: 310_000, highestContributionPaise: 250_000 });
    });

    it("loses no money when many payments land at the same moment", async () => {
      // 25 payments of different amounts, each in its own transaction, all at once.
      // A read-then-write in JavaScript would drop some; the single UPDATE can't.
      const id = (await getArtifactIdBySlug(pool, "mercedes-petronas-jacket"))!;
      const amounts = Array.from({ length: 25 }, (_, i) => 1_000 + i * 100);
      await Promise.all(amounts.map((a) => withTransaction(pool, (client) => recordArtifactFunding(client, id, a))));
      const { body } = await request(t.url).get("/api/artifacts/mercedes-petronas-jacket");
      expect(body.fundingRaisedPaise).toBe(amounts.reduce((x, y) => x + y, 0));
      expect(body.highestContributionPaise).toBe(Math.max(...amounts));
    });

    it("rolls the totals back if the payment's transaction fails", async () => {
      const id = (await getArtifactIdBySlug(pool, "graffiti-skateboard"))!;
      await expect(
        withTransaction(pool, async (client) => {
          await recordArtifactFunding(client, id, 75_000);
          throw new Error("something later in the webhook transaction failed");
        }),
      ).rejects.toThrow("later in the webhook");
      const { body } = await request(t.url).get("/api/artifacts/graffiti-skateboard");
      expect(body.fundingRaisedPaise).toBe(0);
    });

    it("the database refuses impossible totals (highest above total, negative)", async () => {
      await expect(
        pool.query("UPDATE artifacts SET highest_contribution_paise = 5000 WHERE slug = 'macbook-pro'"),
      ).rejects.toThrow(/check constraint/);
      await expect(
        pool.query("UPDATE artifacts SET funding_raised_paise = -1 WHERE slug = 'macbook-pro'"),
      ).rejects.toThrow(/check constraint/);
    });

    it("every contribution must name a real artifact", async () => {
      const { body: fan } = await onboard(await newGoogleUser(), { name: "No Artifact" });
      await expect(
        pool.query(
          "INSERT INTO contributions (user_id, amount_paise, idempotency_key) VALUES ($1, 1000, $2)",
          [fan.id, randomUUID()],
        ),
      ).rejects.toThrow(/artifact_id/);
    });
  });

  // ---------------------------------------------------------------- step 4: payments

  /** An onboarded user, ready to pay. */
  async function payer(name = "Payer"): Promise<{ cookie: string; userId: string }> {
    const cookie = await newGoogleUser();
    const res = await onboard(cookie, { name });
    return { cookie, userId: res.body.id };
  }

  const orderRequest = (cookie: string, body: { artifactSlug?: string; amountInr?: string; idempotencyKey?: string } = {}) =>
    request(t.url)
      .post("/api/payments/orders")
      .set("cookie", cookie)
      .send({ artifactSlug: "macbook-pro", amountInr: "500", idempotencyKey: randomUUID(), ...body });

  /** Razorpay-shaped webhook, signed like Razorpay signs it. */
  function webhook(event: string, entity: Record<string, unknown>, eventId = `evt_${randomUUID()}`) {
    const body = JSON.stringify({ entity: "event", event, payload: { payment: { entity } } });
    return request(t.url)
      .post("/api/webhooks/razorpay")
      .set("content-type", "application/json")
      .set("x-razorpay-event-id", eventId)
      .set("x-razorpay-signature", createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex"))
      .send(body);
  }

  const payment = (orderId: string, over: Record<string, unknown> = {}) => ({
    id: `pay_${randomUUID().slice(0, 8)}`,
    order_id: orderId,
    amount: 50_000,
    currency: "INR",
    status: "captured",
    method: "upi",
    vpa: "dora.d@okhdfc",
    email: "payer@example.com",
    error_description: null,
    ...over,
  });

  const contribution = async (id: string) =>
    (
      await pool.query(
        `SELECT status, amount_paise::int AS amount, razorpay_payment_id, upi_vpa, failure_reason, metadata
           FROM contributions WHERE id = $1`,
        [id],
      )
    ).rows[0];
  const userTotal = async (userId: string) =>
    (await pool.query("SELECT total_contributed_paise::int AS n FROM users WHERE id = $1", [userId])).rows[0].n;
  const artifactTotals = async (slug: string) =>
    (
      await pool.query(
        "SELECT funding_raised_paise::int AS raised, highest_contribution_paise::int AS highest FROM artifacts WHERE slug = $1",
        [slug],
      )
    ).rows[0];

  describe("POST /api/payments/orders", () => {
    it("creates a PENDING contribution and a Razorpay order, sending ids only to Razorpay", async () => {
      const { cookie, userId } = await payer();
      const key = randomUUID();
      const res = await orderRequest(cookie, { artifactSlug: "graffiti-skateboard", amountInr: "250.50", idempotencyKey: key });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ amountPaise: 25_050, currency: "INR", keyId: "rzp_test_fake", prefill: { name: "Payer" } });
      expect(res.body.orderId).toMatch(/^order_/);

      expect(gateway.orderRequests).toEqual([
        { amountPaise: 25_050, receipt: key, notes: { contribution_id: res.body.contributionId, artifact: "graffiti-skateboard" } },
      ]);
      const { rows } = await pool.query(
        `SELECT c.user_id, c.status, c.amount_paise::int AS amount, c.razorpay_order_id, a.slug
           FROM contributions c JOIN artifacts a ON a.id = c.artifact_id WHERE c.id = $1`,
        [res.body.contributionId],
      );
      expect(rows[0]).toEqual({ user_id: userId, status: "PENDING", amount: 25_050, razorpay_order_id: res.body.orderId, slug: "graffiti-skateboard" });
    });

    it("returns the same order for a repeated idempotency key, without a second Razorpay call", async () => {
      const { cookie } = await payer();
      const key = randomUUID();
      const first = await orderRequest(cookie, { idempotencyKey: key });
      const again = await orderRequest(cookie, { idempotencyKey: key });
      expect([first.status, again.status]).toEqual([201, 200]);
      expect(again.body.orderId).toBe(first.body.orderId);
      expect(gateway.orderRequests).toHaveLength(1);
    });

    it("creates exactly one order when the same click arrives twice at the same moment", async () => {
      const { cookie } = await payer();
      gateway.orderDelayMs = 150; // both requests are in flight while Razorpay "thinks"
      const key = randomUUID();
      const [a, b] = await Promise.all([orderRequest(cookie, { idempotencyKey: key }), orderRequest(cookie, { idempotencyKey: key })]);
      expect([a.status, b.status].sort()).toEqual([200, 201]);
      expect(a.body.orderId).toBe(b.body.orderId);
      expect(gateway.orderRequests).toHaveLength(1);
      const { rows } = await pool.query("SELECT count(*)::int AS n FROM contributions");
      expect(rows[0].n).toBe(1);
    });

    it("refuses a reused key with a different amount or artifact, or from another user (409)", async () => {
      const { cookie } = await payer("One");
      const key = randomUUID();
      await orderRequest(cookie, { idempotencyKey: key });
      expect((await orderRequest(cookie, { idempotencyKey: key, amountInr: "501" })).status).toBe(409);
      expect((await orderRequest(cookie, { idempotencyKey: key, artifactSlug: "graffiti-skateboard" })).status).toBe(409);
      const other = await payer("Two");
      expect((await orderRequest(other.cookie, { idempotencyKey: key })).status).toBe(409);
      expect(gateway.orderRequests).toHaveLength(1);
    });

    it("refuses a key whose contribution has already finished (409)", async () => {
      const { cookie } = await payer();
      const key = randomUUID();
      const order = await orderRequest(cookie, { idempotencyKey: key });
      await webhook("payment.captured", payment(order.body.orderId));
      const again = await orderRequest(cookie, { idempotencyKey: key });
      expect(again.status).toBe(409);
      expect(again.body.error).toMatch(/SUCCEEDED/);
    });

    it("404 for an artifact that doesn't exist, and no contribution is created", async () => {
      const { cookie } = await payer();
      expect((await orderRequest(cookie, { artifactSlug: "ferrari" })).status).toBe(404);
      const { rows } = await pool.query("SELECT count(*)::int AS n FROM contributions");
      expect(rows[0].n).toBe(0);
    });

    it("on a Razorpay outage answers 502, keeps the attempt, and a retry with the same key resumes", async () => {
      const { cookie } = await payer();
      const key = randomUUID();
      gateway.failNextOrder = true;
      const failed = await orderRequest(cookie, { idempotencyKey: key });
      expect(failed.status).toBe(502);
      const { rows } = await pool.query("SELECT status, razorpay_order_id FROM contributions WHERE idempotency_key = $1", [key]);
      expect(rows).toEqual([{ status: "PENDING", razorpay_order_id: null }]);

      const retry = await orderRequest(cookie, { idempotencyKey: key });
      expect(retry.status).toBe(201);
      expect(gateway.orderRequests).toHaveLength(2);
      const after = await pool.query("SELECT count(*)::int AS n, max(razorpay_order_id) AS order FROM contributions");
      expect(after.rows[0]).toEqual({ n: 1, order: retry.body.orderId });
    });
  });

  describe("POST /api/webhooks/razorpay (step 4)", () => {
    async function pendingOrder(amountInr = "500", artifactSlug = "macbook-pro") {
      const p = await payer();
      const res = await orderRequest(p.cookie, { amountInr, artifactSlug });
      return { ...p, orderId: res.body.orderId as string, contributionId: res.body.contributionId as string };
    }

    it("payment.captured: SUCCEEDED, masked UPI ID, totals updated, feed and socket updated", async () => {
      const { userId, orderId, contributionId } = await pendingOrder();
      const pay = payment(orderId);
      const res = await webhook("payment.captured", pay);
      expect(res.status).toBe(200);
      expect(res.body.result).toBe("applied");

      expect(await contribution(contributionId)).toEqual({
        status: "SUCCEEDED",
        amount: 50_000,
        razorpay_payment_id: pay.id,
        upi_vpa: "do***@okhdfc", // never the full UPI ID
        failure_reason: null,
        metadata: { method: "upi" },
      });
      expect(await userTotal(userId)).toBe(50_000);
      expect(await artifactTotals("macbook-pro")).toEqual({ raised: 50_000, highest: 50_000 });

      expect(t.sent).toHaveLength(1);
      expect(t.sent[0]).toMatchObject({ userId, update: { contributionId, razorpayOrderId: orderId, status: "SUCCEEDED", amountPaise: 50_000 } });

      const feed = await request(t.url).get("/api/contributions/feed");
      expect(feed.body.items).toHaveLength(1);
      expect(JSON.stringify(feed.body)).not.toMatch(/okhdfc|payer@example/);
    });

    it("counts a redelivered event once (same event id)", async () => {
      const { userId, orderId } = await pendingOrder();
      const pay = payment(orderId);
      const first = await webhook("payment.captured", pay, "evt_same");
      const second = await webhook("payment.captured", pay, "evt_same");
      expect([first.body.result, second.body.result]).toEqual(["applied", "duplicate"]);
      expect(await userTotal(userId)).toBe(50_000);
      expect(t.sent).toHaveLength(1);
    });

    it("counts payment.captured + order.paid for the same payment once", async () => {
      const { userId, orderId } = await pendingOrder();
      const pay = payment(orderId);
      const a = await webhook("payment.captured", pay);
      const b = await webhook("order.paid", pay);
      expect([a.body.result, b.body.result]).toEqual(["applied", "no-change"]);
      expect(await userTotal(userId)).toBe(50_000);
      expect(await artifactTotals("macbook-pro")).toEqual({ raised: 50_000, highest: 50_000 });
    });

    it("counts once even when 10 deliveries of the same payment arrive at the same moment", async () => {
      const { userId, orderId } = await pendingOrder();
      const pay = payment(orderId);
      const results = await Promise.all(Array.from({ length: 10 }, (_, i) => webhook(i % 2 ? "order.paid" : "payment.captured", pay)));
      expect(results.every((r) => r.status === 200)).toBe(true);
      expect(results.filter((r) => r.body.result === "applied")).toHaveLength(1);
      expect(await userTotal(userId)).toBe(50_000);
      expect(await artifactTotals("macbook-pro")).toEqual({ raised: 50_000, highest: 50_000 });
    });

    it("payment.failed, then a successful retry on the same order", async () => {
      const { userId, orderId, contributionId } = await pendingOrder();
      await webhook("payment.failed", payment(orderId, { status: "failed", error_description: "Payment was declined by the bank" }));
      expect(await contribution(contributionId)).toMatchObject({ status: "FAILED", failure_reason: "Payment was declined by the bank" });
      expect(await userTotal(userId)).toBe(0);

      await webhook("payment.captured", payment(orderId));
      expect(await contribution(contributionId)).toMatchObject({ status: "SUCCEEDED", failure_reason: null });
      expect(await userTotal(userId)).toBe(50_000);
      expect(t.sent.map((s) => s.update.status)).toEqual(["FAILED", "SUCCEEDED"]);
    });

    it("a late payment.failed never undoes SUCCEEDED", async () => {
      const { userId, orderId, contributionId } = await pendingOrder();
      await webhook("payment.captured", payment(orderId));
      const late = await webhook("payment.failed", payment(orderId, { status: "failed", error_description: "late" }));
      expect(late.body.result).toBe("no-change");
      expect(await contribution(contributionId)).toMatchObject({ status: "SUCCEEDED", failure_reason: null });
      expect(await userTotal(userId)).toBe(50_000);
    });

    it("a captured amount that doesn't match the order is not counted", async () => {
      const { userId, orderId, contributionId } = await pendingOrder("500");
      const res = await webhook("payment.captured", payment(orderId, { amount: 100 }));
      expect(res.status).toBe(200);
      expect(res.body.result).toBe("no-change");
      expect(await contribution(contributionId)).toMatchObject({ status: "PENDING" });
      expect(await userTotal(userId)).toBe(0);
      expect(await artifactTotals("macbook-pro")).toEqual({ raised: 0, highest: 0 });
    });

    it("acknowledges unknown orders, unhandled events and malformed payloads (so Razorpay stops retrying)", async () => {
      expect((await webhook("payment.captured", payment("order_not_ours"))).body).toEqual({ ok: true, result: "no-change" });
      expect((await webhook("payment.authorized", payment("order_not_ours"))).body).toEqual({ ok: true, result: "ignored" });
      expect((await webhook("payment.captured", { id: "pay_x" })).body).toEqual({ ok: true, result: "malformed" });
    });

    it("keeps the highest contribution per artifact across several payers", async () => {
      for (const amountInr of ["500", "2000", "750"]) {
        const { orderId } = await pendingOrder(amountInr, "mercedes-petronas-jacket");
        await webhook("payment.captured", payment(orderId, { amount: Number(amountInr) * 100 }));
      }
      expect(await artifactTotals("mercedes-petronas-jacket")).toEqual({ raised: 325_000, highest: 200_000 });
      expect(await artifactTotals("macbook-pro")).toEqual({ raised: 0, highest: 0 });
    });

    it("pushes the update to the payer's open socket", async () => {
      const { cookie, orderId, contributionId } = await pendingOrder();
      const socket: Socket = connect(t.url, { transports: ["websocket"], reconnection: false, extraHeaders: { cookie } });
      try {
        await new Promise<void>((resolve, reject) => {
          socket.once("connect", () => resolve());
          socket.once("connect_error", reject);
        });
        const got = new Promise<ContributionUpdate>((resolve) => socket.once("contribution:updated", resolve));
        await webhook("payment.captured", payment(orderId));
        expect(await got).toMatchObject({ contributionId, status: "SUCCEEDED", amountPaise: 50_000 });
      } finally {
        socket.disconnect();
      }
    });
  });

  describe("reconciliation (lost webhooks)", () => {
    const logger = createLogger("silent", false);
    const notified: ContributionUpdate[] = [];
    const run = () =>
      reconcilePendingContributions({
        pool,
        gateway,
        logger,
        notifier: { contributionUpdated: (_userId, u) => void notified.push(u) },
      });

    /** A contribution with an order, made to look `minutesAgo` old. */
    async function oldOrder(minutesAgo: number, amountInr = "500") {
      const p = await payer();
      const res = await orderRequest(p.cookie, { amountInr });
      await pool.query("UPDATE contributions SET created_at = NOW() - make_interval(mins => $2) WHERE id = $1", [
        res.body.contributionId,
        minutesAgo,
      ]);
      return { ...p, orderId: res.body.orderId as string, contributionId: res.body.contributionId as string };
    }

    const gp = (orderId: string, status: GatewayPayment["status"], over: Partial<GatewayPayment> = {}): GatewayPayment => ({
      id: `pay_${randomUUID().slice(0, 8)}`,
      orderId,
      status,
      amountPaise: 50_000,
      currency: "INR",
      method: "upi",
      vpa: "dora.d@okhdfc",
      errorDescription: status === "failed" ? "declined" : null,
      ...over,
    });

    beforeEach(() => {
      notified.length = 0;
    });

    it("settles a captured payment whose webhook never came, exactly once", async () => {
      const { userId, orderId, contributionId } = await oldOrder(20);
      gateway.payments.set(orderId, [gp(orderId, "failed"), gp(orderId, "captured")]);

      expect(await run()).toEqual({ checked: 1, fixed: 1, errors: 0 });
      expect(await contribution(contributionId)).toMatchObject({ status: "SUCCEEDED", upi_vpa: "do***@okhdfc" });
      expect(await userTotal(userId)).toBe(50_000);
      expect(notified).toHaveLength(1);

      // Now SUCCEEDED: no longer picked up, nothing counted twice.
      expect(await run()).toEqual({ checked: 0, fixed: 0, errors: 0 });
      expect(await userTotal(userId)).toBe(50_000);
    });

    it("leaves recent orders to their webhook, and in-progress payments alone", async () => {
      const recent = await oldOrder(2);
      gateway.payments.set(recent.orderId, [gp(recent.orderId, "captured")]);
      const inProgress = await oldOrder(30);
      gateway.payments.set(inProgress.orderId, [gp(inProgress.orderId, "authorized")]);
      const noAttempt = await oldOrder(30);

      expect(await run()).toEqual({ checked: 2, fixed: 0, errors: 0 });
      for (const c of [recent, inProgress, noAttempt]) expect((await contribution(c.contributionId)).status).toBe("PENDING");
    });

    it("marks FAILED when every attempt failed", async () => {
      const { orderId, contributionId } = await oldOrder(20);
      gateway.payments.set(orderId, [gp(orderId, "failed"), gp(orderId, "failed", { errorDescription: "UPI PIN incorrect" })]);
      await run();
      expect(await contribution(contributionId)).toMatchObject({ status: "FAILED", failure_reason: "UPI PIN incorrect" });
    });

    it("one gateway error doesn't stop the rest of the batch", async () => {
      const broken = await oldOrder(40);
      gateway.fetchFailsFor.add(broken.orderId);
      const ok = await oldOrder(30);
      gateway.payments.set(ok.orderId, [gp(ok.orderId, "captured")]);

      expect(await run()).toEqual({ checked: 2, fixed: 1, errors: 1 });
      expect((await contribution(ok.contributionId)).status).toBe("SUCCEEDED");
      expect((await contribution(broken.contributionId)).status).toBe("PENDING");
    });

    it("and the webhook arriving after reconciliation changes nothing", async () => {
      const { userId, orderId } = await oldOrder(20);
      const captured = gp(orderId, "captured");
      gateway.payments.set(orderId, [captured]);
      await run();
      const late = await webhook("payment.captured", payment(orderId, { id: captured.id }));
      expect(late.body.result).toBe("no-change");
      expect(await userTotal(userId)).toBe(50_000);
    });
  });
});
