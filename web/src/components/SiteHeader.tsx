// Top bar shared by every page: the site name (links home) on the left,
// page-specific controls (account, back link) on the right.
import Link from "next/link";
import type { ReactNode } from "react";
import styles from "./SiteHeader.module.css";

export function SiteHeader({ children }: { children?: ReactNode }) {
  return (
    <header className={styles.header}>
      <Link href="/" className={styles.brand}>
        fund<span className={styles.accent}>/</span>my-artifact
      </Link>
      <div className={styles.right}>{children}</div>
    </header>
  );
}
