// The lifecycle of a contribution, as an explicit state machine.
//
//   PENDING ──captured──► SUCCEEDED   (final)
//      │                     ▲
//      └──failed──► FAILED ──┘ (captured: the payer retried on the same order)
//
// No refunds: SUCCEEDED is final, which is what lets the artifact and user
// totals be stored counters that only ever go up. REFUNDED stays in the
// database enum (Postgres can't easily drop an enum value) but nothing can
// reach it.
//
// Every status change in the code goes through assertTransition, so an
// out-of-order or replayed webhook can't, for example, move a SUCCEEDED
// contribution to FAILED, or count the same money twice.

export const CONTRIBUTION_STATUSES = ["PENDING", "SUCCEEDED", "FAILED", "REFUNDED"] as const;
export type ContributionStatus = (typeof CONTRIBUTION_STATUSES)[number];

const ALLOWED: Record<ContributionStatus, readonly ContributionStatus[]> = {
  PENDING: ["SUCCEEDED", "FAILED"],
  // Razorpay sends payment.failed for each failed attempt, but the order stays
  // open: a later attempt on the same order can still be captured.
  FAILED: ["SUCCEEDED"],
  SUCCEEDED: [], // final: no refunds
  REFUNDED: [],
};

export class InvalidTransitionError extends Error {
  constructor(
    readonly from: ContributionStatus,
    readonly to: ContributionStatus,
  ) {
    super(`illegal contribution status change ${from} -> ${to}`);
  }
}

export function canTransition(from: ContributionStatus, to: ContributionStatus): boolean {
  return ALLOWED[from].includes(to);
}

export function assertTransition(from: ContributionStatus, to: ContributionStatus): void {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
}
