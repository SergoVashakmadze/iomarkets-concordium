// In-memory store for the demo server. Production keeps the same rows in SQLite; nothing here
// survives a restart, which is what a local demo wants.

export interface QuoteRow {
  quoteId: string;
  type: "esim" | "topup" | "payout";
  offerId: string;
  country: string;
  brand: string;
  /** The recipient identifier (a phone number for top-ups; "" for an eSIM). */
  recipient: string;
  priceMicro: number;
  expiresAt: number;
  /** Concordium account a presented, verified badge proved at quote time. */
  buyerOwner?: string;
  /** Set once a payment has claimed this quote. */
  orderId?: string;
}

export type OrderStatus = "paid" | "delivered" | "failed" | "refunded" | "refund_failed";

export interface OrderRow {
  id: string;
  quoteId: string;
  status: OrderStatus;
  type: string;
  offerId: string;
  country: string;
  brand: string;
  recipientHash: string;
  priceMicro: number;
  payer: string;
  settlementTxid: string;
  network: string;
  paidAmount: string;
  /** Absent = CCD; otherwise the PLT token id the order was paid in. */
  paidAsset?: string;
  buyerOwner: string;
  supplierTxId?: string;
  receiptJson?: string;
  refundTxid?: string;
  error?: string;
  createdAt: string;
}

export class Db {
  readonly quotes = new Map<string, QuoteRow>();
  readonly orders = new Map<string, OrderRow>();
  private readonly refunds: Array<{ at: string; usdMicro: number }> = [];

  insertQuote(q: QuoteRow): void { this.quotes.set(q.quoteId, q); }
  getQuote(id: string): QuoteRow | undefined { return this.quotes.get(id); }
  setQuoteBuyerOwner(id: string, owner: string): void { const q = this.quotes.get(id); if (q) q.buyerOwner = owner; }

  insertOrder(o: OrderRow): void { this.orders.set(o.id, o); }
  getOrder(id: string): OrderRow | undefined { return this.orders.get(id); }
  updateOrder(id: string, patch: Partial<OrderRow>): OrderRow {
    const o = { ...this.orders.get(id)!, ...patch };
    this.orders.set(id, o);
    return o;
  }

  recordRefund(usdMicro: number): void { this.refunds.push({ at: new Date().toISOString(), usdMicro }); }
  /** Used by CcdRefunder's daily cap (src/ccd.ts). */
  refundsSentTodayMicro(): number {
    const day = new Date().toISOString().slice(0, 10);
    return this.refunds.filter((r) => r.at.startsWith(day)).reduce((a, r) => a + r.usdMicro, 0);
  }
}
