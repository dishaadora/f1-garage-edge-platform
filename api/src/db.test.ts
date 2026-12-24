// Integration tests against a real PostgreSQL (fakes can't catch SQL mistakes).
//
// Skipped unless TEST_DATABASE_URL is set (see .env.test.example), so
// `npm test` still passes with Docker off. Every test starts from empty
// tables, so the database name must end in _test: this suite must never be
// able to wipe the development database.
import { randomUUID } from "node:crypto";
import { io as connect, type Socket } from "socket.io-client";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getArtifactIdBySlug, recordArtifactFunding } from "./artifacts/repository.js";
import { createPool, withTransaction, type Pool } from "./db.js";
import { runMigrations } from "./migrations.js";
import type { ContributionUpdate } from "./payments/events.js";
import { login, startTestServer, type TestServer } from "./test-helpers.js";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

describe.skipIf(!TEST_DATABASE_URL)("with a real database", () => {
  let pool: Pool;
  let t: TestServer;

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
    t = await startTestServer({ pool });
  });

  beforeEach(async () => {
    // artifacts keeps its three seeded rows (from migration 004); only the totals reset.
    await pool.query("TRUNCATE contributions, users, webhook_events CASCADE");
    await pool.query("UPDATE artifacts SET funding_raised_paise = 0, highest_contribution_paise = 0");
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
});
