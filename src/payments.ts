// Small helpers around the x402 wire format: what the facilitator told us after
// settlement, and what the payer signed before it. Concordium only in this mirror
// (production also reads Algorand payment groups here).

export interface Settled { txid: string; payer?: string; network?: string }

/** Parse the PAYMENT-RESPONSE header the middleware sets once the facilitator has settled. */
export function settledFromHeader(raw: string | null | undefined): Settled | undefined {
  if (!raw) return undefined;
  try {
    const d = JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as Record<string, unknown>;
    if (d.success === false) return undefined;
    const txid = (d.transaction ?? d.txid ?? d.txHash) as string | undefined;
    if (!txid) return undefined;
    return { txid, payer: typeof d.payer === "string" ? d.payer : undefined, network: typeof d.network === "string" ? d.network : undefined };
  } catch {
    return undefined;
  }
}

/**
 * Who is paying, read from the payment header BEFORE settlement.
 *
 * `replayKey` is sender+nonce: the transaction hash is not known until the facilitator has
 * sponsor-signed it, and a nonce can only be spent once on-chain.
 * `amount` is what the payer actually signed for (micro-CCD) — the authoritative figure to record,
 * since the facilitator enforces strict equality with the requirement. A stablecoin (PLT) transfer carries
 * its amount inside CBOR, so `amount` is absent there and the order records the quoted units.
 * `asset` is set only for a non-CCD asset (a PLT token id), from the requirement the payer accepted;
 * x402 refuses an `accepted` that is not one of ours, so it can only name an asset we offered.
 */
export interface PaymentInfo { network: "ccd"; sender: string; replayKey: string; amount?: string; asset?: string }

export function paymentInfo(header: string | null | undefined): PaymentInfo | undefined {
  if (!header) return undefined;
  try {
    const decoded = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as {
      accepted?: { asset?: unknown };
      payload?: { signedTransaction?: { header?: { sender?: unknown; nonce?: unknown }; payload?: { amount?: unknown } } };
    };
    const tx = decoded.payload?.signedTransaction;
    const sender = tx?.header?.sender, nonce = tx?.header?.nonce, amount = tx?.payload?.amount;
    if (typeof sender !== "string" || (typeof nonce !== "number" && typeof nonce !== "string")) return undefined;
    const asset = decoded.accepted?.asset;
    const plt = typeof asset === "string" && asset !== "" && asset.toUpperCase() !== "CCD" ? { asset } : {};
    return { network: "ccd", sender, replayKey: `ccd:${sender}:${nonce}`, amount: amount === undefined ? undefined : String(amount), ...plt };
  } catch {
    return undefined;
  }
}

/**
 * Refuses a payment that has already SETTLED here. Checking and recording are separate on
 * purpose: recording at presentation time would lock out a payer whose settlement failed
 * (a dropped connection) when they retry. Only a confirmed settlement commits.
 */
export class ReplayGuard {
  private seen = new Map<string, number>();
  constructor(private readonly ttlMs = 15 * 60_000) {}
  has(key: string, now = Date.now()): boolean {
    const exp = this.seen.get(key);
    return exp !== undefined && exp > now;
  }
  record(key: string, now = Date.now()): void {
    this.seen.set(key, now + this.ttlMs);
    if (this.seen.size > 5_000) for (const [k, e] of this.seen) if (e <= now) this.seen.delete(k);
  }
}
