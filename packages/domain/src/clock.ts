/** Time enters the domain only as values; the apps read it from a Clock and pass it in. */
export interface Clock {
  /** Epoch milliseconds, UTC. */
  nowMs(): number;
}
