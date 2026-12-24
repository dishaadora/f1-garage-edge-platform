// Shapes of the API's JSON and socket.io events, as the frontend sees them.
// Kept in step by hand with api/src (payments/events.ts, auth/routes.ts).
// If they drift, a shared package (e.g. packages/contracts) is the next step.

export type ContributionStatus = "PENDING" | "SUCCEEDED" | "FAILED" | "REFUNDED";

export interface ContributionUpdate {
  contributionId: string;
  razorpayOrderId: string | null;
  status: ContributionStatus;
  amountPaise: number;
  failureReason: string | null;
  updatedAt: string;
}

export type SessionInfo =
  | { signedIn: false }
  | {
      signedIn: true;
      needsOnboarding: boolean;
      user: { id: string | null; name: string; email: string; avatarUrl: string | null };
    };

export interface ServerToClientEvents {
  "contribution:updated": (update: ContributionUpdate) => void;
}

export interface Profile {
  id: string;
  name: string;
  email: string;
  avatarUrl: string | null;
  totalContributedPaise: number;
  createdAt: string;
}

export interface OwnContribution {
  id: string;
  artifactSlug: string;
  artifactName: string;
  amountPaise: number;
  currency: string;
  status: ContributionStatus;
  razorpayOrderId: string | null;
  upiVpa: string | null; // masked by the API
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Me {
  profile: Profile;
  contributions: OwnContribution[];
}

/** Public feed: deliberately no email, UPI ID or ids. */
export interface FeedItem {
  name: string;
  artifactSlug: string;
  artifactName: string;
  avatarUrl: string | null;
  amountPaise: number;
  createdAt: string;
}

export interface FeedPage {
  items: FeedItem[];
  nextCursor: string | null;
}

/** Something people fund. Totals are stored by the API and only go up. */
export interface Artifact {
  slug: string;
  name: string;
  description: string;
  imagePath: string; // under public/, e.g. /artifacts/macbook-pro.svg
  imageAlt: string;
  tags: string[];
  fundingRaisedPaise: number;
  highestContributionPaise: number;
}
