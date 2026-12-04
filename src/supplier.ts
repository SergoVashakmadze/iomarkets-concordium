// A mock supplier, so the demo runs without any real eSIM or top-up provider.
// Behaviour the demo relies on:
//   - the India eSIM is a fixed $7.54 (754 CCD at the demo rate of $0.01/CCD, as in the recorded testnet order);
//   - a Jio top-up costs $0.0131 per INR, so 100 INR is $1.31 (131 CCD);
//   - a top-up to a number ending in 0000 is REJECTED by the "operator", which triggers the CCD refund;
//   - the payout offer exists only to show that CCD will not pay for anything that moves money onward.

export interface Offer {
  offerId: string;
  type: "esim" | "topup" | "payout";
  country: string;
  brand: string;
  name: string;
  /** Fixed price in micro-USD, or undefined for an any-amount offer priced per unit. */
  priceMicro?: number;
  /** micro-USD per unit of local currency, for any-amount offers. */
  microPerUnit?: number;
  currency?: string;
}

export const OFFERS: Offer[] = [
  { offerId: "mock-esim-in-5gb-30d", type: "esim", country: "IN", brand: "ESIM", name: "India eSIM · 5 GB · 30 days", priceMicro: 7_540_000 },
  { offerId: "mock-in-jio-airtime", type: "topup", country: "IN", brand: "JIO", name: "Jio airtime (any amount, INR)", microPerUnit: 13_100, currency: "INR" },
  { offerId: "mock-payout-ng-bank", type: "payout", country: "NG", brand: "NGBANK", name: "Bank transfer · NGN (never payable in CCD)", microPerUnit: 700, currency: "NGN" },
];

export interface PurchaseResult { status: "delivered" | "failed"; supplierTxId: string; error?: string; confirmation?: Record<string, string> }

export class MockSupplier {
  readonly name = "mock";
  listOffers(type?: string, country?: string): Offer[] {
    return OFFERS.filter((o) => (!type || o.type === type) && (!country || o.country === country));
  }
  getOffer(id: string): Offer | undefined { return OFFERS.find((o) => o.offerId === id); }
  async purchase(orderId: string, offer: Offer, recipient: string): Promise<PurchaseResult> {
    const supplierTxId = `mock_${orderId}`;
    if (recipient.endsWith("0000")) return { status: "failed", supplierTxId, error: "MOCK_OPERATOR_REJECTED" };
    return offer.type === "esim"
      ? { status: "delivered", supplierTxId, confirmation: { iccid: `8991000000${orderId.slice(-8)}`, activation: "LPA:1$mock.example$DEMO" } }
      : { status: "delivered", supplierTxId, confirmation: { operator_ref: supplierTxId } };
  }
}
