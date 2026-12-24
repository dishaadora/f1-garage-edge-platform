// /artifacts/<slug>: one artifact's page, reached by clicking the centre item of the spotlight.
//
// The slug isn't known at build time, so with cacheComponents the client part
// that reads it (useParams) must sit inside <Suspense>; the fallback is what
// gets prerendered.
import Link from "next/link";
import { Suspense } from "react";
import { SiteHeader } from "@/components/SiteHeader";
import { ArtifactDetail } from "./ArtifactDetail";

export default function ArtifactPage() {
  return (
    <>
      <SiteHeader>
        <Link href="/" className="btn">
          ← All artifacts
        </Link>
      </SiteHeader>
      <main style={{ width: "100%", maxWidth: 1100, margin: "0 auto", padding: "2.5rem 1.5rem 4rem" }}>
        <Suspense fallback={<p>Loading…</p>}>
          <ArtifactDetail />
        </Suspense>
      </main>
    </>
  );
}
