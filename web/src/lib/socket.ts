// socket.io client: receives `contribution:updated` pushes from garage-api.
//
// withCredentials sends the session cookie on the handshake; that is the
// socket's only authentication. Reconnection is automatic. Events sent while
// disconnected are NOT replayed, so on every (re)connect the page should
// re-fetch GET /api/users/me to catch up; the server state is the truth.
import { io, type Socket } from "socket.io-client";
import { API_URL } from "./api";
import type { ServerToClientEvents } from "./types";

export type GarageSocket = Socket<ServerToClientEvents, Record<string, never>>;

export function connectGarageSocket(): GarageSocket {
  return io(API_URL, { withCredentials: true });
}
