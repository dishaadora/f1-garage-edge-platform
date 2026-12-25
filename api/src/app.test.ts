import { createHmac, randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WEBHOOK_SECRET, login, startTestServer, type TestServer } from "./test-helpers.js";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
});
afterAll(async () => {
  await t.close();
});

const sign = (body: string) => createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");

describe("health", () => {
  it("reports 503 when the database is unreachable", async () => {
    const res = await request(t.url).get("/api/health");
    expect(res.status).toBe(503);
    expect(res.body.status).toBe("error");
  });
});

describe("POST /api/webhooks/razorpay", () => {
  const body = JSON.stringify({ event: "payment.captured", payload: {} });

  it("rejects a bad signature with 401", async () => {
    const res = await request(t.url)
      .post("/api/webhooks/razorpay")
      .set("content-type", "application/json")
      .set("x-razorpay-signature", "deadbeef")
      .set("x-razorpay-event-id", "evt_1")
      .send(body);
    expect(res.status).toBe(401);
  });

  it("rejects a body changed after signing", async () => {
    const res = await request(t.url)
      .post("/api/webhooks/razorpay")
      .set("content-type", "application/json")
      .set("x-razorpay-signature", sign(body))
      .set("x-razorpay-event-id", "evt_1")
      .send(body.replace("captured", "failed"));
    expect(res.status).toBe(401);
  });

  it("requires the event id header (needed for dedupe)", async () => {
    const res = await request(t.url)
      .post("/api/webhooks/razorpay")
      .set("content-type", "application/json")
      .set("x-razorpay-signature", sign(body))
      .send(body);
    expect(res.status).toBe(400);
  });

  it("passes a correctly signed event on to the handler (500 with the database down, so Razorpay retries)", async () => {
    const res = await request(t.url)
      .post("/api/webhooks/razorpay")
      .set("content-type", "application/json")
      .set("x-razorpay-signature", sign(body))
      .set("x-razorpay-event-id", "evt_1")
      .send(body);
    expect(res.status).toBe(500);
  });

  it("needs no session cookie and no CORS (server-to-server)", async () => {
    const res = await request(t.url).post("/api/webhooks/razorpay").send(body);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("auth", () => {
  it("GET /api/auth/session says signed out without a cookie", async () => {
    const res = await request(t.url).get("/api/auth/session");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ signedIn: false });
  });

  it("GET /api/auth/google redirects to Google with state and PKCE", async () => {
    const res = await request(t.url).get("/api/auth/google");
    expect(res.status).toBe(302);
    const location = new URL(res.headers.location as string);
    expect(location.hostname).toBe("accounts.google.com");
    expect(location.searchParams.get("state")).toBeTruthy();
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(res.headers["set-cookie"]?.[0]).toMatch(/garage\.sid=.*HttpOnly.*SameSite=Lax/i);
  });

  it("callback with a forged state is refused", async () => {
    const res = await request(t.url).get("/api/auth/google/callback?code=abc&state=forged");
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("http://localhost:3000/?authError=1");
  });

  it("session shows needsOnboarding for a new Google user", async () => {
    const cookie = await login(t.url, null);
    const res = await request(t.url).get("/api/auth/session").set("cookie", cookie);
    expect(res.body).toMatchObject({ signedIn: true, needsOnboarding: true, user: { email: "fan@example.com" } });
  });

  it("logout ends the session", async () => {
    const cookie = await login(t.url, "user-1");
    expect((await request(t.url).post("/api/auth/logout").set("cookie", cookie)).status).toBe(204);
    const after = await request(t.url).get("/api/auth/session").set("cookie", cookie);
    expect(after.body).toEqual({ signedIn: false });
  });
});

describe("REST guards and validation", () => {
  it("CORS allows only the frontend origin, with credentials", async () => {
    const ok = await request(t.url).get("/api/auth/session").set("origin", "http://localhost:3000");
    expect(ok.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
    expect(ok.headers["access-control-allow-credentials"]).toBe("true");
    const evil = await request(t.url).get("/api/auth/session").set("origin", "https://evil.example");
    expect(evil.headers["access-control-allow-origin"]).not.toBe("https://evil.example");
  });

  it("POST /api/payments/orders needs a session (401), then a profile (403)", async () => {
    const body = { artifactSlug: "macbook-pro", amountInr: "100", idempotencyKey: randomUUID() };
    expect((await request(t.url).post("/api/payments/orders").send(body)).status).toBe(401);
    const cookie = await login(t.url, null);
    expect((await request(t.url).post("/api/payments/orders").set("cookie", cookie).send(body)).status).toBe(403);
  });

  it("POST /api/payments/orders validates artifact, amount and idempotency key", async () => {
    const cookie = await login(t.url, "user-1");
    const ok = { artifactSlug: "macbook-pro", amountInr: "100", idempotencyKey: randomUUID() };
    const bad = [
      { ...ok, amountInr: "9.99" },
      { ...ok, amountInr: "100.001" },
      { ...ok, amountInr: "100001" },
      { ...ok, idempotencyKey: "not-a-uuid" },
      { ...ok, artifactSlug: "../etc/passwd" },
      { amountInr: "100", idempotencyKey: randomUUID() },
    ];
    for (const body of bad) {
      const res = await request(t.url).post("/api/payments/orders").set("cookie", cookie).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const res = await request(t.url).post("/api/payments/orders").set("cookie", cookie).send(ok);
    expect(res.status).toBe(500); // valid request reaches the service, whose database is down
  });

  it("rejects non-JSON POST bodies with 415 (CSRF defence)", async () => {
    const cookie = await login(t.url, "user-1");
    const res = await request(t.url)
      .post("/api/payments/orders")
      .set("cookie", cookie)
      .set("content-type", "text/plain")
      .send('{"amountInr":"100"}');
    expect(res.status).toBe(415);
  });

  it("POST /api/users/profile validates the display name", async () => {
    const cookie = await login(t.url, null);
    for (const name of [" a ", "<script>x</script>", "x".repeat(101)]) {
      const res = await request(t.url).post("/api/users/profile").set("cookie", cookie).send({ name });
      expect(res.status, name).toBe(400);
    }
  });

  it("GET /api/users/me needs a session (401), then a profile (403)", async () => {
    expect((await request(t.url).get("/api/users/me")).status).toBe(401);
    const cookie = await login(t.url, null);
    expect((await request(t.url).get("/api/users/me").set("cookie", cookie)).status).toBe(403);
  });

  it("GET /api/contributions/feed rejects a bad limit or cursor", async () => {
    for (const q of ["limit=0", "limit=51", "limit=abc", "before=not-a-cursor"]) {
      expect((await request(t.url).get(`/api/contributions/feed?${q}`)).status, q).toBe(400);
    }
  });

  it("unknown routes return JSON 404", async () => {
    const res = await request(t.url).get("/api/nope");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "not found" });
  });
});
