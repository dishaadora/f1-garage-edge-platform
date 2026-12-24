// REST client for garage-api. `credentials: "include"` sends the HttpOnly
// session cookie cross-origin (localhost:3000 -> localhost:4000); the API's
// CORS config allows exactly this origin.
import type { Artifact, FeedPage, Me, Profile, SessionInfo } from "./types";

export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    ...init,
    credentials: "include",
    headers: { ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers },
  });
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (body as { error?: string }).error ?? res.statusText);
  return body as T;
}

export const getSession = () => api<SessionInfo>("/api/auth/session");
export const logout = () => api<void>("/api/auth/logout", { method: "POST" });
/** Full-page navigation, not fetch: Google's consent screen must load in the tab. */
export const signInUrl = `${API_URL}/api/auth/google`;

export const saveProfile = (body: { name: string; avatarUrl?: string }) =>
  api<Profile>("/api/users/profile", { method: "POST", body: JSON.stringify(body) });
export const getMe = () => api<Me>("/api/users/me");
export const getArtifacts = () => api<{ items: Artifact[] }>("/api/artifacts").then((r) => r.items);
export const getArtifact = (slug: string) => api<Artifact>(`/api/artifacts/${encodeURIComponent(slug)}`);
export const getFeed = (before?: string) =>
  api<FeedPage>(`/api/contributions/feed${before ? `?before=${encodeURIComponent(before)}` : ""}`);

/** 50000 paise -> "₹500.00", with Indian digit grouping (₹1,00,000.00). */
export const formatPaise = (paise: number) =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" }).format(paise / 100);
