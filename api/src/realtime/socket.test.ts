import { io as connect, type Socket } from "socket.io-client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ContributionUpdate } from "../payments/events.js";
import { login, startTestServer, type TestServer } from "../test-helpers.js";

let t: TestServer;
const sockets: Socket[] = [];

beforeAll(async () => {
  t = await startTestServer();
});
afterEach(() => {
  sockets.splice(0).forEach((s) => s.disconnect());
});
afterAll(async () => {
  await t.close();
});

function open(cookie?: string, transports: Array<"websocket" | "polling"> = ["websocket"]): Socket {
  const s = connect(t.url, {
    transports,
    reconnection: false,
    extraHeaders: cookie ? { cookie } : {},
  });
  sockets.push(s);
  return s;
}

// Checks s.connected first: a socket may finish connecting while the test is
// still awaiting something else, before this listener is attached.
const connected = (s: Socket) =>
  new Promise<void>((resolve, reject) => {
    if (s.connected) return resolve();
    s.once("connect", () => resolve());
    s.once("connect_error", reject);
  });

const update: ContributionUpdate = {
  contributionId: "c-1",
  razorpayOrderId: "order_1",
  status: "SUCCEEDED",
  amountPaise: 50_000,
  failureReason: null,
  updatedAt: new Date(0).toISOString(),
};

describe("socket.io", () => {
  it("works over HTTP long-polling, the transport browsers start with", async () => {
    // Regression: socket.io must be wired before Express, or Express answers
    // /socket.io/ polling requests with 404. WebSocket-only tests hid this.
    const s = open(await login(t.url, "user-p"), ["polling"]);
    await connected(s);
    const got = new Promise<ContributionUpdate>((resolve) => s.once("contribution:updated", resolve));
    t.realtime.contributionUpdated("user-p", update);
    expect(await got).toEqual(update);
  });

  it("refuses a connection without a session", async () => {
    await expect(connected(open())).rejects.toThrow("unauthorized");
  });

  it("delivers contribution:updated to every tab of that user, and only that user", async () => {
    const a1 = open(await login(t.url, "user-a"));
    const a2 = open(await login(t.url, "user-a"));
    const b = open(await login(t.url, "user-b"));
    await Promise.all([connected(a1), connected(a2), connected(b)]);

    const gotB: ContributionUpdate[] = [];
    b.on("contribution:updated", (u) => gotB.push(u));
    const received = Promise.all(
      [a1, a2].map((s) => new Promise<ContributionUpdate>((resolve) => s.once("contribution:updated", resolve))),
    );

    t.realtime.contributionUpdated("user-a", update);

    expect(await received).toEqual([update, update]);
    await new Promise((r) => setTimeout(r, 100));
    expect(gotB).toEqual([]);
  });

  it("a socket opened before onboarding gets updates after linkSessionToUser", async () => {
    const cookie = await login(t.url, null);
    const s = open(cookie);
    await connected(s);

    // Find this socket's session id the way the profile route would have it.
    const sid = decodeURIComponent(cookie.split("=")[1]!).slice(2).split(".")[0]!;
    t.realtime.linkSessionToUser(sid, "user-new");

    const got = new Promise<ContributionUpdate>((resolve) => s.once("contribution:updated", resolve));
    t.realtime.contributionUpdated("user-new", update);
    expect(await got).toEqual(update);
  });

  it("logout disconnects the session's sockets", async () => {
    const cookie = await login(t.url, "user-c");
    const s = open(cookie);
    await connected(s);
    const closed = new Promise<string>((resolve) => s.once("disconnect", resolve));
    await fetch(`${t.url}/api/auth/logout`, { method: "POST", headers: { cookie } });
    expect(await closed).toBe("io server disconnect");
  });
});
