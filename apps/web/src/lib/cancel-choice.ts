import type { CancelReasonCode } from '@tableflow/types';

/** What a waiter confirmed when rejecting or cancelling an order (A-201). */
export interface CancelChoice {
  /** What the guest is told. */
  readonly reasonCode: CancelReasonCode;
  /** The staff's own text; the guest never sees it. */
  readonly reason: string | undefined;
}

/** The transition's body for a confirmed choice: the code always, the text when given. */
export function cancelTransitionBody(choice: CancelChoice): {
  readonly to: 'CANCELLED';
  readonly reasonCode: CancelReasonCode;
  readonly reason?: string;
} {
  return choice.reason === undefined
    ? { to: 'CANCELLED', reasonCode: choice.reasonCode }
    : { to: 'CANCELLED', reasonCode: choice.reasonCode, reason: choice.reason };
}
