"use client";

// One artifact's page. The other artifacts sit in a narrow column on the left,
// each small and in its own box, stacked vertically; hovering one shows its
// name and funding raised, clicking it opens its page.
import Image from "next/image";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import { formatPaise, getArtifacts } from "@/lib/api";
import type { Artifact } from "@/lib/types";
import styles from "./ArtifactDetail.module.css";

export function ArtifactDetail() {
  const { slug } = useParams<{ slug: string }>();
  // One request for all of them: the page needs the others for the side column anyway.
  const [artifacts, setArtifacts] = useState<Artifact[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getArtifacts()
      .then(setArtifacts)
      .catch((e: Error) => setError(e.message));
  }, []);

  if (error) {
    return (
      <>
        <p style={{ color: "crimson" }}>{error}</p>
        <Link href="/">← Back</Link>
      </>
    );
  }
  if (!artifacts) return <p>Loading…</p>;

  const artifact = artifacts.find((a) => a.slug === slug);
  if (!artifact) {
    return (
      <>
        <p style={{ color: "crimson" }}>Artifact not found.</p>
        <Link href="/">← Back</Link>
      </>
    );
  }
  const others = artifacts.filter((a) => a.slug !== slug);

  return (
    <div className={styles.layout}>
      <nav className={styles.others} aria-label="Other artifacts">
        <span className={styles.label}>Also fund</span>
        {others.map((a) => (
          <Link
            key={a.slug}
            href={`/artifacts/${a.slug}`}
            className={styles.otherBox}
            aria-label={`${a.name}: ${formatPaise(a.fundingRaisedPaise)} raised`}
          >
            <Image src={a.imagePath} alt={a.imageAlt} width={140} height={140} />
            <span className={styles.otherCaption} aria-hidden="true">
              <strong>{a.name}</strong>
              <span>{formatPaise(a.fundingRaisedPaise)} raised</span>
            </span>
          </Link>
        ))}
      </nav>

      <article className={styles.main}>
        <div className={styles.imageWrap}>
          <Image
            src={artifact.imagePath}
            alt={artifact.imageAlt}
            width={480}
            height={480}
            priority
            className={styles.mainImage}
          />
        </div>

        <div className={styles.info}>
          <p className={styles.tags}>
            {artifact.tags.map((t) => (
              <span key={t} className={styles.tag}>
                #{t}
              </span>
            ))}
          </p>
          <h1>{artifact.name}</h1>
          <p className={styles.description}>{artifact.description}</p>

          <dl className={styles.stats}>
            <div className={styles.stat}>
              <dt>Funding raised</dt>
              <dd>{formatPaise(artifact.fundingRaisedPaise)}</dd>
            </div>
            <div className={styles.stat}>
              <dt>Highest contribution</dt>
              <dd>{artifact.highestContributionPaise > 0 ? formatPaise(artifact.highestContributionPaise) : "—"}</dd>
            </div>
          </dl>

          <button className={`btn btn-primary ${styles.cta}`} disabled title="UPI checkout arrives in step 4">
            Contribute any amount
          </button>
          <p className={styles.note}>UPI checkout arrives in step 4.</p>
        </div>
      </article>
    </div>
  );
}
