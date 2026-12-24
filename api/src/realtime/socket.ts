// socket.io: pushes payment status changes to the signed-in user's browser.
//
// Flow:  Razorpay --webhook--> API --commit--> notifier --socket.io--> browser
// The webhook stays the source of truth; socket.io only replaces the spec's
// "poll /api/users/me every 2 s" with an instant push.
//
// Auth: the socket.io handshake runs through the same express-session
// middleware as the REST API, so the session cookie that signed the user in
// also authenticates the socket. No token is ever handed to page JavaScript.
//
// Rooms: each socket joins "session:<sid>" (so logout can disconnect it) and,
// once the user has a profile, "user:<id>" (so every open tab of that user
// gets the update).
//
// Scaling note: rooms live in this process's memory. With more than one API
// replica, add @socket.io/postgres-adapter so an event emitted on one replica
// reaches sockets connected to another.
import type { Server as HttpServer } from "node:http";
import type { Request, RequestHandler } from "express";
import { Server } from "socket.io";
import type { Logger } from "../logger.js";
import type { ContributionNotifier, ContributionUpdate } from "../payments/events.js";

export interface ServerToClientEvents {
  "contribution:updated": (update: ContributionUpdate) => void;
}

// The browser only listens; it never sends payment data over the socket.
export type ClientToServerEvents = Record<string, never>;

export interface Realtime extends ContributionNotifier {
  /** After onboarding: add the session's open sockets to the user's room. */
  linkSessionToUser(sessionId: string, userId: string): void;
  /** On logout: close every socket opened with that session. */
  disconnectSession(sessionId: string): void;
  close(): Promise<void>;
}

const userRoom = (userId: string) => `user:${userId}`;
const sessionRoom = (sessionId: string) => `session:${sessionId}`;

export function createRealtime(
  httpServer: HttpServer,
  opts: { webOrigin: string; sessionMiddleware: RequestHandler; logger: Logger },
): Realtime {
  const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer, {
    cors: { origin: opts.webOrigin, credentials: true },
    serveClient: false,
  });

  // Run express-session on the handshake request, so socket.request.session exists.
  io.engine.use(opts.sessionMiddleware);

  io.use((socket, next) => {
    const req = socket.request as Request;
    if (!req.session?.identity) return next(new Error("unauthorized"));
    next();
  });

  io.on("connection", (socket) => {
    const req = socket.request as Request;
    void socket.join(sessionRoom(req.session.id));
    if (req.session.userId) void socket.join(userRoom(req.session.userId));
    opts.logger.debug({ socketId: socket.id, userId: req.session.userId ?? null }, "socket connected");
  });

  return {
    contributionUpdated(userId, update) {
      io.to(userRoom(userId)).emit("contribution:updated", update);
    },
    linkSessionToUser(sessionId, userId) {
      io.in(sessionRoom(sessionId)).socketsJoin(userRoom(userId));
    },
    disconnectSession(sessionId) {
      io.in(sessionRoom(sessionId)).disconnectSockets(true);
    },
    close() {
      // io.close() also closes the HTTP server it is attached to.
      return new Promise((resolve) => void io.close(() => resolve()));
    },
  };
}
