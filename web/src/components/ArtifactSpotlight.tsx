"use client";

// Spotlight / podium carousel for the artifacts.
//
// - All items sit in a row, image only (no card behind it). The one in the
//   centre is the spotlight: full size, raised, on top, full colour. The side
//   items are small (70%) and faint (20% opacity).
// - Hovering (or keyboard-focusing) any item shows its name and funding raised
//   above it. The caption is drawn outside the image so the side items'
//   faintness doesn't fade it too.
// - Moving the spotlight: the ‹ › buttons, the Left/Right arrow keys (with
//   focus anywhere in the carousel), or clicking a side item. Items glide
//   between positions; the carousel wraps around.
// - Clicking the centre item opens its page.
import Image from "next/image";
import Link from "next/link";
import { useState, type KeyboardEvent, type MouseEvent } from "react";
import { formatPaise } from "@/lib/api";
import type { Artifact } from "@/lib/types";
import styles from "./ArtifactSpotlight.module.css";

export function ArtifactSpotlight({ artifacts }: { artifacts: Artifact[] }) {
  const n = artifacts.length;
  // Start with the middle item (by display order) in the spotlight.
  const [active, setActive] = useState(Math.floor(n / 2));
  const [hovered, setHovered] = useState<string | null>(null);
  const move = (delta: number) => setActive((a) => (((a + delta) % n) + n) % n);

  // Position relative to the spotlight: 0 centre, -1 left, +1 right, and so on.
  const positionOf = (i: number) => {
    let p = (((i - active) % n) + n) % n;
    if (p > n / 2) p -= n;
    return p;
  };

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      move(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      move(1);
    }
  }

  if (n === 0) return null;
  const current = artifacts[active]!;
  const hoveredIndex = artifacts.findIndex((a) => a.slug === hovered);
  const hoveredArtifact = hoveredIndex >= 0 ? artifacts[hoveredIndex] : undefined;

  return (
    <section className={styles.carousel} aria-roledescription="carousel" aria-label="Artifacts to fund" onKeyDown={onKeyDown}>
      <button className={`${styles.arrow} ${styles.prev}`} onClick={() => move(-1)} aria-label="Previous artifact">
        ‹
      </button>

      <div className={styles.stage}>
        {artifacts.map((a, i) => {
          const pos = positionOf(i);
          const isCentre = pos === 0;
          const onClick = (e: MouseEvent) => {
            if (isCentre) return; // centre: follow the link to the artifact's page
            e.preventDefault(); // side: bring it into the spotlight instead
            setActive(i);
          };
          return (
            <Link
              key={a.slug}
              href={`/artifacts/${a.slug}`}
              onClick={onClick}
              className={`${styles.item} ${isCentre ? styles.centre : styles.side}`}
              style={{ "--pos": pos } as React.CSSProperties}
              aria-label={isCentre ? `${a.name}: open its page` : `Show ${a.name}`}
              aria-current={isCentre ? "true" : undefined}
              onMouseEnter={() => setHovered(a.slug)}
              onMouseLeave={() => setHovered((h) => (h === a.slug ? null : h))}
              onFocus={() => setHovered(a.slug)}
              onBlur={() => setHovered((h) => (h === a.slug ? null : h))}
            >
              <Image src={a.imagePath} alt={a.imageAlt} width={520} height={520} sizes="(max-width: 1300px) 40vw, 520px" />
            </Link>
          );
        })}

        {hoveredArtifact && (
          <div
            className={`${styles.caption} ${positionOf(hoveredIndex) === 0 ? styles.captionCentre : styles.captionSide}`}
            style={{ "--pos": positionOf(hoveredIndex) } as React.CSSProperties}
            aria-hidden="true" /* the link's aria-label already says this */
          >
            <strong>{hoveredArtifact.name}</strong>
            <span>{formatPaise(hoveredArtifact.fundingRaisedPaise)} raised</span>
          </div>
        )}
      </div>

      <button className={`${styles.arrow} ${styles.next}`} onClick={() => move(1)} aria-label="Next artifact">
        ›
      </button>

      {/* Screen readers hear which artifact is now in the spotlight. */}
      <p className={styles.srOnly} aria-live="polite">
        {current.name}, {formatPaise(current.fundingRaisedPaise)} raised. {active + 1} of {n}.
      </p>
    </section>
  );
}
