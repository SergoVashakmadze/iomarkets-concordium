// The refund interfaces and the per-day ceiling that src/ccd.ts builds on.
// Trimmed from the production file: the Algorand refunder and the hot wallet are not part of this mirror.

/** What an order was actually paid in. */
export interface RefundContext {
  /** CAIP-2 id of the settlement network, e.g. "ccd:4221…". */
  network?: string;
  /** Atomic units of the settled asset (micro-CCD for CCD). */
  paidAmount?: string;
  /** What was paid on that network: "CCD" (or absent) for the native coin, else a PLT token id. */
  asset?: string;
}

export interface Refunder {
  /** Returns the refund txid. Throws on failure (caller records refund_failed).
   *  `amountMicro` is always the USD-micro price (the unit the daily cap counts in). */
  send(orderId: string, payer: string, amountMicro: number, ctx?: RefundContext): Promise<string>;
  address(): string | null;
}

/**
 * The per-UTC-day refund ceiling, kept as a running total rather than re-queried per
 * send. The caller records a refund only *after* send() resolves, so a fresh query
 * would miss anything still in flight and let concurrent refunds both pass the check.
 */
export class DailyCap {
  private state = { day: "", micro: 0 };
  constructor(private readonly capMicro: number, private readonly seed: () => number) {}

  /** Throws if this amount would breach the cap; otherwise counts it as spent. */
  reserve(amountMicro: number): void {
    const day = new Date().toISOString().slice(0, 10);
    if (this.state.day !== day) this.state = { day, micro: this.seed() };
    const total = this.state.micro + amountMicro;
    if (total > this.capMicro) {
      throw new Error(`refund daily cap reached (${total} > ${this.capMicro} micro-USD) — refund manually`);
    }
    this.state.micro = total;
  }

  /** Give back a reservation whose send failed — no money moved. */
  release(amountMicro: number): void {
    this.state.micro = Math.max(0, this.state.micro - amountMicro);
  }
}
