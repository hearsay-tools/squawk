export type DeliveryControlOptions =
  | { kind: 'reject'; match: string; persistent?: boolean }
  | { kind: 'hold-ack' | 'hold-steer-ack' | 'hold-response'; match: string; probe?: boolean };
/** The text or number a probe frame carries. */
export const DELIVERY_PROBE: string;
export type DeliveryKind = DeliveryControlOptions['kind'];
export function createDeliveryControl(root: string, options: DeliveryControlOptions): {
  path: string;
  held(): boolean;
  release(): void;
  lift(): void;
};
/** Throws on a malformed control. A kind outside `supportedKinds` makes the mock exit with
 *  an error naming the variable when an input matches, before it answers that input. */
export function readDeliveryControl(supportedKinds: readonly DeliveryKind[]): {
  kind: DeliveryKind;
  /** True when this input must be rejected now; a non-persistent rule claims once across processes. */
  rejects(text: string): boolean;
  /** Sends the acknowledgement now, or after release for a matching hold-ack, without blocking the caller. */
  ack(text: string, send: () => void): void;
  /** `ack` for input steered into a running turn, held by its own kind. */
  steerAck(text: string, send: () => void): void;
  /** Undefined when nothing is held; for a matching hold-response, a promise that resolves on release.
   *  A synchronous answer lets a mock that cannot await decide at once whether to buffer. */
  holdResponse(text: string): Promise<void> | undefined;
  /** With `probe: true`, writes one passive native frame per hold through `send`, on the event-loop
   *  turn after the call. It travels the wire that carries the turn's frames, behind every frame the
   *  mock wrote for the held input, so a runner that has mapped it has read all of them. */
  probe(send: (marker: string) => void): void;
};
