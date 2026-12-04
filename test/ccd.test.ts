// Concordium settlement. The properties worth pinning:
//   - the CCD amount is integer, rounded UP, and identical on both sides of the strict-equality check;
//   - a CCD order is held to a narrow envelope (products, size, badge owner);
//   - the order, its receipt (v3) and its refund all name Concordium, and the refund goes back in CCD.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { MiddlewareHandler } from "hono";
import { CONCORDIUM_TESTNET_CAIP2 } from "@x402/concordium";
import { ccdMicroFor, formatCcd, formatUnits, rateMicro, caip2Of, unitsFor, decimalsOf, type CcdRuntime, type PltOffer } from "../src/ccd.js";
import { paymentInfo } from "../src/payments.js";
import { DailyCap, type RefundContext, type Refunder } from "../src/refunds.js";
import { canonicalize, generateKeypair, signReceipt, verifyReceipt } from "../src/receipt.js";
import { buildDemoApp } from "../src/app.js";
import { Db } from "../src/db.js";

const kp = generateKeypair();
const CCD = CONCORDIUM_TESTNET_CAIP2;
const PAYER = "3m2r8mcDcrju1sfpZNZsr75zCxasBJMwgXSGwGE8xU88TQ87em";
const OTHER = "4EZo6mjG2Tz79Pxn3xU69Cao5pPSZ9AKDoB9R53v1So7gcKVEz";

describe("CCD pricing", () => {
  it("converts at the disclosed rate with integer maths, rounding up", () => {
    expect(ccdMicroFor(1_310_000, 0.01)).toBe(131_000_000n);
    expect(ccdMicroFor(1, 0.01)).toBe(100n);
    expect(ccdMicroFor(1_000_001, 0.03)).toBe(33_333_367n); // never rounds down in the seller's disfavour
    expect(formatCcd(131_000_000n)).toBe("131.000000");
    expect(formatCcd("1")).toBe("0.000001");
  });
  it("refuses a rate or a price that would make nonsense", () => {
    expect(() => rateMicro(0)).toThrow();
    expect(() => rateMicro(Number.NaN)).toThrow();
    expect(() => ccdMicroFor(0, 0.01)).toThrow();
    expect(() => ccdMicroFor(1.5, 0.01)).toThrow();
  });
  it("prices a stablecoin at its own decimals and rate, with the same rounding", () => {
    expect(unitsFor(1_310_000, 0.01, 6)).toBe(ccdMicroFor(1_310_000, 0.01)); // CCD is the 6-decimal case
    expect(unitsFor(1_310_000, 1.1, 2)).toBe(120n); // $1.31 at $1.10/EUR = 1.1909… → 1.20, rounded up
    expect(formatUnits(120n, 2)).toBe("1.20");
    expect(decimalsOf("eudemo", { plt: { tokenId: "EUDemo", decimals: 2, usdPerToken: 1.1 } })).toBe(2);
    expect(() => decimalsOf("EURR", undefined)).toThrow(/unknown asset/);
  });
  it("maps networks to the CAIP-2 ids x402 uses", () => {
    expect(caip2Of("testnet")).toBe(CCD);
  });
});

const ccdHeader = (sender = PAYER, nonce: number | string = 7, amount: string | number = "131000000", asset?: string) =>
  Buffer.from(JSON.stringify({
    x402Version: 2, accepted: { network: CCD, ...(asset ? { asset } : {}) },
    payload: { signedTransaction: { header: { sender, nonce }, payload: { type: "transfer", toAddress: OTHER, amount } } },
  })).toString("base64");

describe("paymentInfo", () => {
  it("reads sender, nonce-based replay key and signed amount from a Concordium header", () => {
    expect(paymentInfo(ccdHeader())).toEqual({ network: "ccd", sender: PAYER, replayKey: `ccd:${PAYER}:7`, amount: "131000000" });
  });
  it("returns undefined for garbage rather than throwing", () => {
    expect(paymentInfo("not base64 json")).toBeUndefined();
    expect(paymentInfo(undefined)).toBeUndefined();
    expect(paymentInfo(Buffer.from('{"payload":{"signedTransaction":{"header":{}}}}').toString("base64"))).toBeUndefined();
  });
});

describe("receipt v3", () => {
  const base = {
    order_id: "ord_1", status: "delivered" as const, product_type: "esim", offer_id: "o", country: "IN", brand: "ESIM", recipient_hash: "h",
    amount_usdc: "1.310000", payer: PAYER, settlement_txid: "ab".repeat(32), supplier: "mock", supplier_tx_id: "s", refund_txid: "", issued_at: "2026-11-17T00:00:00Z",
  };
  it("signs the network, asset, amount and badge owner, and any tampering breaks it", () => {
    const r = signReceipt({ ...base, network: CCD, paid_asset: "CCD", paid_amount: "131000000", buyer_badge_owner: PAYER }, kp.privateKey);
    expect(r.payload.v).toBe(3);
    expect(verifyReceipt(r)).toBe(true);
    for (const patch of [{ paid_amount: "1" }, { network: "algorand:x" }, { buyer_badge_owner: OTHER }, { paid_asset: "USDC" }]) {
      expect(verifyReceipt({ ...r, payload: { ...r.payload, ...patch } }), JSON.stringify(patch)).toBe(false);
    }
  });
  it("keeps the v1 canonical form for receipts without a network", () => {
    const r = signReceipt(base, kp.privateKey);
    expect(r.payload.v).toBe(1);
    expect(JSON.parse(canonicalize(r.payload))).toHaveLength(16);
  });
});

describe("refund daily cap", () => {
  it("refuses past the cap and gives back a released reservation", () => {
    const cap = new DailyCap(1_000_000, () => 0);
    cap.reserve(600_000);
    expect(() => cap.reserve(600_000)).toThrow(/daily cap/);
    cap.release(600_000);
    expect(() => cap.reserve(600_000)).not.toThrow();
  });
});

// ── the order flow, end to end, with a stand-in for the x402 middleware ──────────────────────

class RecordingRefunder implements Refunder {
  sent: Array<{ orderId: string; payer: string; amount: number; ctx?: RefundContext }> = [];
  async send(orderId: string, payer: string, amount: number, ctx?: RefundContext) { this.sent.push({ orderId, payer, amount, ctx }); return "ff".repeat(32); }
  address() { return OTHER; }
}

const fakeCcdPayment: MiddlewareHandler = async (c, next) => {
  const hash = c.req.header("x-test-hash");
  if (!hash) return c.json({ error: "payment required" }, 402);
  await next();
  c.res.headers.set("PAYMENT-RESPONSE", Buffer.from(JSON.stringify({ success: true, transaction: hash, payer: c.req.header("x-test-payer"), network: CCD })).toString("base64"));
};

function build(opts: { trustMode?: "off" | "optional" | "require"; requireAboveUsd?: number; plt?: PltOffer } = {}) {
  const db = new Db();
  const refunder = new RecordingRefunder();
  const ccd = { network: "testnet", caip2: CCD, payTo: OTHER, usdPerCcd: 0.01, ...(opts.plt ? { plt: opts.plt } : {}), facilitator: {}, refunder } as unknown as CcdRuntime;
  const app = buildDemoApp({
    base: "http://x", receiptPrivateKey: kp.privateKey, ccd, db, refunder, paymentMiddleware: fakeCcdPayment, log: () => {},
    trustPolicy: { mode: opts.trustMode ?? "off", requireAboveUsd: opts.requireAboveUsd ?? 0 },
  });
  return { app, db, refunder };
}
type App = ReturnType<typeof build>["app"];
const post = (body: unknown, headers: Record<string, string> = {}) =>
  ({ method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const quoteEsim = async (app: App) =>
  (await (await app.request("/v1/quote", post({ type: "esim", offerId: "mock-esim-in-5gb-30d" }))).json()) as {
    quoteId: string; price_usdc: string; pay_ccd?: { amount: string; network: string; asset: string; testnet: boolean };
    pay_plt?: { amount: string; network: string; asset: string; usd_per_token: number; testnet: boolean };
  };
const payCcd = (app: App, quoteId: string, o: { sender?: string; nonce?: number; hash?: string; amount?: string; asset?: string } = {}) =>
  app.request("/v1/orders", post({ quoteId }, {
    "PAYMENT-SIGNATURE": ccdHeader(o.sender ?? PAYER, o.nonce ?? 1, o.amount ?? "754000000", o.asset),
    "x-test-hash": o.hash ?? "cd".repeat(32), "x-test-payer": o.sender ?? PAYER,
  }));
const settle = () => new Promise((r) => setTimeout(r, 30));

describe("CCD order flow", () => {
  it("quotes the CCD price at the disclosed rate", async () => {
    const { app } = build();
    const q = await quoteEsim(app);
    expect(q.pay_ccd).toMatchObject({ network: CCD, asset: "CCD", testnet: true, amount: "754.000000" });
  });

  it("asks for payment (402) when none is presented", async () => {
    const { app } = build();
    const q = await quoteEsim(app);
    expect((await app.request("/v1/orders", post({ quoteId: q.quoteId }))).status).toBe(402);
  });

  it("settles, records network and amount, and delivers with a v3 receipt that names Concordium", async () => {
    const { app } = build();
    const q = await quoteEsim(app);
    const res = await payCcd(app, q.quoteId);
    expect(res.status).toBe(202);
    const body = await res.json() as { orderId: string; network: string; paid: { asset: string; amount: string }; settlement_url: string };
    expect(body).toMatchObject({ network: CCD, paid: { asset: "CCD", amount: "754.000000" } });
    expect(body.settlement_url).toContain("testnet.ccdscan.io");
    await settle();
    const done = await (await app.request(`/v1/orders/${body.orderId}`)).json() as { status: string; receipt: { payload: Record<string, unknown> } };
    expect(done.status).toBe("delivered");
    expect(done.receipt.payload).toMatchObject({ v: 3, network: CCD, paid_asset: "CCD", paid_amount: "754000000", settlement_txid: "cd".repeat(32) });
    expect(verifyReceipt(done.receipt as never, kp.publicKey)).toBe(true);
  });

  it("refunds a failed order in CCD, with the amount the payer signed", async () => {
    const { app, refunder } = build();
    const q = await (await app.request("/v1/quote", post({ type: "topup", offerId: "mock-in-jio-airtime", recipient: { phone: "+919876540000" }, amount: 100 }))).json() as { quoteId: string; pay_ccd: { amount: string } };
    expect(q.pay_ccd.amount).toBe("131.000000");
    const res = await payCcd(app, q.quoteId, { amount: "131000000" });
    expect(res.status).toBe(202);
    await settle();
    expect(refunder.sent).toHaveLength(1);
    expect(refunder.sent[0]).toMatchObject({ payer: PAYER, ctx: { network: CCD, paidAmount: "131000000" } });
    const o = await (await app.request(`/v1/orders/${(await res.json() as { orderId: string }).orderId}`)).json() as { status: string; refund_url: string; receipt: { payload: { status: string; v: number; refund_txid: string } } };
    expect(o).toMatchObject({ status: "refunded", receipt: { payload: { status: "refunded", v: 3, refund_txid: "ff".repeat(32) } } });
    expect(o.refund_url).toContain("ccdscan.io");
  });

  it("refuses to replay the same sender+nonce, and a quote cannot be paid twice", async () => {
    const { app } = build();
    const q1 = await quoteEsim(app), q2 = await quoteEsim(app);
    expect((await payCcd(app, q1.quoteId, { nonce: 5, hash: "a1".repeat(32) })).status).toBe(202);
    const again = await payCcd(app, q2.quoteId, { nonce: 5, hash: "b2".repeat(32) });
    expect(again.status).toBe(403);
    expect((await again.json() as { error: string }).error).toMatch(/already used/);
    const twice = await payCcd(app, q1.quoteId, { nonce: 6, hash: "c3".repeat(32) });
    expect(twice.status).toBe(403);
    expect((await twice.json() as { error: string }).error).toMatch(/already paid/);
  });

  it("will not take CCD for a payout: only goods that cannot move money onward", async () => {
    const { app } = build();
    const quote = await (await app.request("/v1/quote", post({ type: "payout", offerId: "mock-payout-ng-bank", amount: 20000 }))).json() as { quoteId: string; pay_ccd?: unknown };
    expect(quote.pay_ccd).toBeUndefined();
    const r = await payCcd(app, quote.quoteId);
    expect(r.status).toBe(403);
    expect((await r.json() as { error: string }).error).toMatch(/cannot be paid in CCD/);
  });

  it("holds the badge owner to the payer: a quote made with someone else's badge cannot be paid by you", async () => {
    const { app, db } = build();
    const q = await quoteEsim(app);
    db.setQuoteBuyerOwner(q.quoteId, OTHER); // as if a badge owned by OTHER had verified at quote time
    const r = await payCcd(app, q.quoteId, { sender: PAYER });
    expect(r.status).toBe(403);
    expect((await r.json() as { error: string }).error).toMatch(/different account than the payer/);
    expect((await payCcd(app, q.quoteId, { sender: OTHER, nonce: 9, hash: "ee".repeat(32) })).status).toBe(202);
  });

  it("TRUST_MODE=require also demands the badge at payment, above the threshold only", async () => {
    const small = build({ trustMode: "require", requireAboveUsd: 1000 });
    expect((await payCcd(small.app, (await quoteEsim(small.app)).quoteId)).status).toBe(202);
    // A quote with no badge owner (made under a looser policy, or inserted directly) is refused at payment.
    const strict = build({ trustMode: "require", requireAboveUsd: 0 });
    const loose = build();
    const q = await quoteEsim(loose.app);
    strict.db.insertQuote({ ...loose.db.getQuote(q.quoteId)! });
    const r = await payCcd(strict.app, q.quoteId);
    expect(r.status).toBe(403);
    expect((await r.json() as { error: string }).error).toMatch(/badge is required/);
  });
});

// ── the optional stablecoin (CCD_PLT_TOKEN) ──────────────────────────────────────────────────

const EUDEMO: PltOffer = { tokenId: "EUDemo", decimals: 6, usdPerToken: 1.1 };

describe("stablecoin option (CCD_PLT_TOKEN)", () => {
  it("is off unless configured: no offer, and a payment in a token is refused before settling", async () => {
    const { app } = build();
    const q = await quoteEsim(app);
    expect(q.pay_plt).toBeUndefined();
    const r = await payCcd(app, q.quoteId, { asset: "EUDemo" });
    expect(r.status).toBe(403);
    expect((await r.json() as { error: string }).error).toMatch(/EUDemo is not accepted/);
  });

  it("offers the token beside CCD at its own disclosed rate", async () => {
    const { app } = build({ plt: EUDEMO });
    const q = await quoteEsim(app);
    expect(q.pay_ccd).toMatchObject({ asset: "CCD", amount: "754.000000" }); // CCD is not displaced
    expect(q.pay_plt).toMatchObject({ network: CCD, asset: "EUDemo", usd_per_token: 1.1, amount: formatUnits(unitsFor(7_540_000, 1.1, 6), 6) });
  });

  it("refuses a token other than the configured one", async () => {
    const { app } = build({ plt: EUDEMO });
    expect((await payCcd(app, (await quoteEsim(app)).quoteId, { asset: "EURR" })).status).toBe(403);
  });

  it("records, receipts and displays the token, and refunds a failed order in the token", async () => {
    const { app, refunder } = build({ plt: EUDEMO });
    const units = unitsFor(7_540_000, 1.1, 6).toString();
    const res = await payCcd(app, (await quoteEsim(app)).quoteId, { asset: "EUDemo", amount: undefined, nonce: 3, hash: "e1".repeat(32) });
    expect(res.status).toBe(202);
    const body = await res.json() as { orderId: string; paid: unknown };
    expect(body.paid).toEqual({ asset: "EUDemo", amount: formatUnits(units, 6), atomic: units });
    await settle();
    const done = await (await app.request(`/v1/orders/${body.orderId}`)).json() as { status: string; receipt: { payload: Record<string, unknown> } };
    expect(done.receipt.payload).toMatchObject({ v: 3, paid_asset: "EUDemo", paid_amount: units });
    expect(verifyReceipt(done.receipt as never, kp.publicKey)).toBe(true);

    const t = await (await app.request("/v1/quote", post({ type: "topup", offerId: "mock-in-jio-airtime", recipient: { phone: "+919876540000" }, amount: 100 }))).json() as { quoteId: string };
    expect((await payCcd(app, t.quoteId, { asset: "EUDemo", nonce: 4, hash: "e2".repeat(32) })).status).toBe(202);
    await settle();
    expect(refunder.sent.at(-1)!.ctx).toMatchObject({ network: CCD, asset: "EUDemo", paidAmount: unitsFor(1_310_000, 1.1, 6).toString() });
  });
});

describe("pinned Concordium cards are served as exact bytes", () => {
  // The on-chain hash is SHA-256 of these bytes; a single re-serialised byte invalidates the badge.
  it.each([
    ["/.well-known/concordium-agent-card.json", "../src/assets/concordium-agent-card.json"],
    ["/.well-known/concordium-demo-buyer-card.json", "../src/assets/concordium-demo-buyer-card.json"],
  ])("%s", async (route, file) => {
    const { app } = build();
    const res = await app.request(route);
    expect(res.status).toBe(200);
    const served = Buffer.from(await res.arrayBuffer());
    expect(served.equals(readFileSync(new URL(file, import.meta.url)))).toBe(true);
    expect(JSON.parse(served.toString()).capabilities.extensions[0].uri).toContain("concordium-badge");
  });
});
