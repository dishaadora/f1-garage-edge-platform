// What the payment code tells the outside world after a status change.
//
// The payment service depends on this small interface, not on socket.io:
// the webhook handler calls notifier.contributionUpdated() AFTER its database
// transaction commits, and src/realtime/ turns that into a socket.io event.
// Tests can pass a fake notifier and check what was sent.
import type { ContributionStatus } from "./state-machine.js";

/** Payload of the `contribution:updated` socket.io event. Never includes the UPI ID. */
export interface ContributionUpdate {
  contributionId: string;
  razorpayOrderId: string | null;
  status: ContributionStatus;
  amountPaise: number;
  failureReason: string | null;
  updatedAt: string; // ISO 8601
}

export interface ContributionNotifier {
  contributionUpdated(userId: string, update: ContributionUpdate): void;
}
