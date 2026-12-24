"use client";

// Home: the artifact spotlight, then recent contributors and your own
// contributions side by side. Account controls and the live-updates dot sit
// in the header. Step 5 turns onboarding into a modal and adds UPI checkout.
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ArtifactSpotlight } from "@/components/ArtifactSpotlight";
import { SiteHeader } from "@/components/SiteHeader";
import { ApiError, formatPaise, getArtifacts, getFeed, getMe, getSession, logout, saveProfile, signInUrl } from "@/lib/api";
import { connectGarageSocket } from "@/lib/socket";
import type { Artifact, ContributionUpdate, FeedPage, Me, SessionInfo } from "@/lib/types";
import styles from "./page.module.css";

type SocketState = "connecting" | "live" | "offline";

export default function Home() {
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Only shown once signed in, which is when the socket starts connecting.
  const [socketState, setSocketState] = useState<SocketState>("connecting");
  const [updates, setUpdates] = useState<ContributionUpdate[]>([]);
  const [me, setMe] = useState<Me | null>(null);
  const [feed, setFeed] = useState<FeedPage | null>(null);
  const [artifacts, setArtifacts] = useState<Artifact[] | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const signedIn = session?.signedIn === true;
  const onboarded = session?.signedIn === true && !session.needsOnboarding;

  const refreshFeed = useCallback(() => {
    getFeed()
      .then(setFeed)
      .catch((e: Error) => setError(`Feed failed: ${e.message}`));
  }, []);

  const refreshArtifacts = useCallback(() => {
    getArtifacts()
      .then(setArtifacts)
      .catch((e: Error) => setError(`Artifacts failed: ${e.message}`));
  }, []);

  const refreshMe = useCallback(() => {
    getMe()
      .then(setMe)
      .catch((e: Error) => setError(`Profile failed: ${e.message}`));
  }, []);

  useEffect(() => {
    getSession()
      .then(setSession)
      .catch((e: Error) => setError(`API unreachable: ${e.message}`));
    refreshFeed(); // public: no sign-in needed
    refreshArtifacts();
  }, [refreshFeed, refreshArtifacts]);

  useEffect(() => {
    if (onboarded) refreshMe();
  }, [onboarded, refreshMe]);

  useEffect(() => {
    if (!signedIn) return;
    const socket = connectGarageSocket();
    socket.on("connect", () => {
      setSocketState("live");
      // socket.io doesn't replay events missed while disconnected: catch up over REST.
      if (onboarded) refreshMe();
    });
    socket.on("disconnect", () => setSocketState("offline"));
    socket.on("connect_error", () => setSocketState("offline"));
    socket.on("contribution:updated", (u) => {
      setUpdates((prev) => [u, ...prev].slice(0, 20));
      refreshMe();
      refreshFeed();
      refreshArtifacts(); // a successful payment raises an artifact's totals
    });
    return () => {
      socket.disconnect();
    };
  }, [signedIn, onboarded, refreshMe, refreshFeed, refreshArtifacts]);

  async function onboard(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const name = String(new FormData(e.currentTarget).get("name") ?? "");
    setSaving(true);
    setFormError(null);
    try {
      await saveProfile({ name });
      setSession(await getSession()); // now needsOnboarding: false
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : "could not save, try again");
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <SiteHeader>
        {session && !session.signedIn && (
          <a href={signInUrl} className="btn btn-primary">
            Sign in with Google
          </a>
        )}
        {session?.signedIn && (
          <>
            <span
              className={`${styles.liveDot} ${socketState === "live" ? styles.live : ""}`}
              title={`Live updates: ${socketState}`}
              aria-label={`Live updates: ${socketState}`}
              role="status"
            />
            <span className={styles.who}>{session.user.name}</span>
            <button className="btn" onClick={() => logout().then(() => setSession({ signedIn: false }))}>
              Sign out
            </button>
          </>
        )}
      </SiteHeader>

      <main className={styles.main}>
        {error && <p className={styles.error}>{error}</p>}

        <section className={styles.hero}>
          <h1>Fund my artifact</h1>
          <p className={styles.subtitle}>Pick an artifact. Contribute any amount. Watch it fill up live.</p>
        </section>

        {artifacts ? (
          <>
            <ArtifactSpotlight artifacts={artifacts} />
            <p className={styles.hint}>← → to browse · hover for details · click the centre item to open it</p>
          </>
        ) : (
          !error && <p className={styles.hint}>Loading artifacts…</p>
        )}

        {session?.signedIn && session.needsOnboarding && (
          <form onSubmit={onboard} className={`${styles.card} ${styles.onboarding}`}>
            <h2>Complete your profile</h2>
            <p className={styles.muted}>Your display name appears on the public list of contributors.</p>
            <div className={styles.row}>
              <input
                name="name"
                aria-label="Display name"
                className={styles.input}
                defaultValue={session.user.name}
                required
                minLength={2}
                maxLength={100}
              />
              <button type="submit" className="btn btn-primary" disabled={saving}>
                {saving ? "Saving…" : "Save"}
              </button>
            </div>
            {formError && <p className={styles.error}>{formError}</p>}
          </form>
        )}

        <div className={styles.columns}>
          <section className={styles.card}>
            <h2>Recent contributors</h2>
            {!feed ? (
              <p className={styles.muted}>Loading…</p>
            ) : feed.items.length === 0 ? (
              <p className={styles.muted}>No contributions yet. Be the first.</p>
            ) : (
              <ul className={styles.list}>
                {feed.items.map((item, i) => (
                  <li key={`${item.createdAt}-${i}`} className={styles.listItem}>
                    <span className={styles.avatar} aria-hidden="true">
                      {item.name.charAt(0).toUpperCase()}
                    </span>
                    <span className={styles.grow}>
                      <strong>{item.name}</strong>
                      <span className={styles.muted}> → {item.artifactName}</span>
                      <span className={styles.date}>{new Date(item.createdAt).toLocaleDateString("en-IN")}</span>
                    </span>
                    <span className={styles.amount}>{formatPaise(item.amountPaise)}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className={styles.card}>
            <h2>Your contributions</h2>
            {!session ? (
              <p className={styles.muted}>Loading…</p>
            ) : !session.signedIn ? (
              <>
                <p className={styles.muted}>Sign in to contribute and see your history.</p>
                <a href={signInUrl} className="btn btn-primary">
                  Sign in with Google
                </a>
              </>
            ) : session.needsOnboarding ? (
              <p className={styles.muted}>Complete your profile above to start contributing.</p>
            ) : !me ? (
              <p className={styles.muted}>Loading…</p>
            ) : (
              <>
                <p className={styles.total}>
                  {formatPaise(me.profile.totalContributedPaise)}
                  <span className={styles.muted}> contributed in total</span>
                </p>
                {me.contributions.length === 0 ? (
                  <p className={styles.muted}>None yet. Open an artifact to contribute (checkout arrives in step 4).</p>
                ) : (
                  <ul className={styles.list}>
                    {me.contributions.map((c) => (
                      <li key={c.id} className={styles.listItem}>
                        <span className={styles.grow}>
                          <strong>{c.artifactName}</strong>
                          <span className={styles.date}>
                            {new Date(c.createdAt).toLocaleDateString("en-IN")}
                            {c.upiVpa && ` · ${c.upiVpa}`}
                          </span>
                        </span>
                        <span className={styles.amount}>{formatPaise(c.amountPaise)}</span>
                        <span className={`${styles.status} ${styles[`status${c.status}`] ?? ""}`}>{c.status.toLowerCase()}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {/* Developer aid until step 5: raw socket.io pushes as they arrive. */}
                <details className={styles.log}>
                  <summary>Live update log ({updates.length})</summary>
                  {updates.length === 0 ? (
                    <p className={styles.muted}>Nothing pushed yet.</p>
                  ) : (
                    <ul>
                      {updates.map((u) => (
                        <li key={`${u.contributionId}-${u.updatedAt}`}>
                          {u.razorpayOrderId ?? u.contributionId}: {u.status}
                        </li>
                      ))}
                    </ul>
                  )}
                </details>
              </>
            )}
          </section>
        </div>
      </main>
    </>
  );
}
