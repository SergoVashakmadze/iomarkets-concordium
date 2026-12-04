// The demo server: the Concordium half of IoMarkets Topup, standing on its own.
//
//   GET  /v1/trust                  seller badge (live-verified) + the buyer policy
//   GET  /v1/catalog                mock offers
//   POST /v1/quote                  badge gate (TRUST_MODE) + the price in CCD (and in the stablecoin, if CCD_PLT_TOKEN)
//   POST /v1/orders                 x402 on Concordium: sponsored CCD transfer, settled in-process
//   GET  /v1/orders/:id             status, settlement/refund links, signed receipt
//   GET  /v1/pubkey                 the receipt signing key
//   GET  /.well-known/concordium-*  the two pinned agent cards, as exact bytes
//
// Production wires the same modules (trust.ts, ccd.ts, receipt.ts) into a larger app that also
// settles USDC on Algorand. That app, its suppliers and its compliance gates are not in this mirror.

import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import { paymentMiddlewareFromHTTPServer } from "@x402/hono";
import { x402ResourceServer, x402HTTPResourceServer, type RoutesConfig, type ProtectedRequestHook, type HTTPRequestContext } from "@x402/core/server";
import { ExactConcordiumScheme } from "@x402/concordium/exact/server";
import { z } from "zod";

import { ccdExplorerTx, ccdMicroFor, formatCcd, formatUnits, unitsFor, type CcdRuntime } from "./ccd.js";
import { BADGE_HEADER, isWellFormedBadge, TrustGate, type TrustMode, type TrustVerdict } from "./trust.js";
import { derivePublicKey, hashRecipient, recipientPepper, signReceipt, type Receipt } from "./receipt.js";
import { paymentInfo, ReplayGuard, settledFromHeader } from "./payments.js";
import type { Refunder } from "./refunds.js";
import { Db, type OrderRow } from "./db.js";
import { MockSupplier } from "./supplier.js";

type Env = { Variables: { pendingQuote?: string } };

/** What may be bought with CCD: goods that cannot move money onward. No payouts. */
export const CCD_PRODUCTS = ["topup", "esim"] as const;

export interface DemoDeps {
  /** Public base URL, used in links. */
  base: string;
  /** Hex ed25519 key that signs receipts. */
  receiptPrivateKey: string;
  /** Concordium settlement. Absent = quotes and the badge gate work; orders answer 503. */
  ccd?: CcdRuntime;
  /** Refunds go here. Defaults to ccd.refunder. Tests pass a recorder. */
  refunder?: Refunder;
  trust?: TrustGate;
  trustPolicy: { mode: TrustMode; requireAboveUsd: number };
  /** The seller's own badge, shown live-verified on GET /v1/trust. */
  ownBadge?: string;
  maxOrderUsd?: number;
  quoteTtlSec?: number;
  /** Test seam: replaces the x402 middleware. */
  paymentMiddleware?: MiddlewareHandler;
  db?: Db;
  supplier?: MockSupplier;
  log?: (m: string) => void;
}

const QuoteBody = z.object({
  type: z.enum(["esim", "topup", "payout"]),
  offerId: z.string().max(80),
  recipient: z.object({ phone: z.string().max(20).optional() }).optional(),
  amount: z.number().positive().max(1_000_000).optional(),
  agentBadge: z.string().max(80).optional(),
});

const toMicro = (usd: number) => Math.round(usd * 1_000_000);
const usd = (micro: number) => `$${(micro / 1_000_000).toFixed(2)}`;
const fmtUsd = (micro: number) => (micro / 1_000_000).toFixed(6);
const id = (prefix: string) => `${prefix}_${randomBytes(9).toString("base64url")}`;

export function buildDemoApp(deps: DemoDeps): Hono<Env> {
  const app = new Hono<Env>();
  const db = deps.db ?? new Db();
  const supplier = deps.supplier ?? new MockSupplier();
  const guard = new ReplayGuard();
  const log = deps.log ?? ((m: string) => console.log(m));
  const pubkey = derivePublicKey(deps.receiptPrivateKey);
  const pepper = recipientPepper(deps.receiptPrivateKey);
  const maxOrderMicro = toMicro(deps.maxOrderUsd ?? 20);
  const ttl = (deps.quoteTtlSec ?? 600) * 1000;
  const policy = deps.trustPolicy;
  const trust = deps.trust ?? (policy.mode !== "off" || deps.ownBadge ? new TrustGate({ network: "testnet" }) : undefined);
  const refunder = deps.refunder ?? deps.ccd?.refunder;

  // ── free routes ───────────────────────────────────────────────────────────────────────

  app.get("/healthz", (c) => c.json({ ok: true, ccd: !!deps.ccd, network: deps.ccd?.network ?? null }));
  app.get("/v1/pubkey", (c) => c.json({ public_key: pubkey, algorithm: "ed25519" }));

  // Both cards are pinned on-chain by SHA-256: serve the file's bytes, never a re-serialisation.
  for (const name of ["concordium-agent-card.json", "concordium-demo-buyer-card.json"]) {
    const bytes = readFileSync(new URL(`./assets/${name}`, import.meta.url));
    app.get(`/.well-known/${name}`, () => new Response(bytes, { headers: { "content-type": "application/json" } }));
  }

  app.get("/v1/trust", async (c) => {
    const own = deps.ownBadge && isWellFormedBadge(deps.ownBadge) && trust ? await trust.verify(deps.ownBadge) : undefined;
    return c.json({
      network: "testnet",
      mode: policy.mode,
      requireAboveUsd: policy.mode === "require" ? policy.requireAboveUsd : undefined,
      seller: deps.ownBadge ? { badge: deps.ownBadge, verification: own } : null,
      buyer: {
        howToPresent: `${BADGE_HEADER}: <your badge> on POST /v1/quote, or the agentBadge body field`,
        verifiedBy: "https://agent-registry-mcp.concordium.com/v1/check-badge/<badge>?network=testnet",
        caveat: "A badge shows a verified party is answerable for the agent. It does not prove the agent behaves well, and it is not a sanctions or KYC check.",
      },
      settlement: deps.ccd
        ? {
            network: deps.ccd.caip2, asset: "CCD", payTo: deps.ccd.payTo, usd_per_ccd: deps.ccd.usdPerCcd, fees: "sponsored by the seller",
            ...(deps.ccd.plt ? { stablecoin: { asset: deps.ccd.plt.tokenId, usd_per_token: deps.ccd.plt.usdPerToken, decimals: deps.ccd.plt.decimals } } : {}),
          }
        : null,
    });
  });

  app.get("/v1/catalog", (c) => {
    const limit = Math.min(Number(c.req.query("limit") ?? 50) || 50, 50);
    const offers = supplier.listOffers(c.req.query("type"), c.req.query("country")).slice(0, limit);
    return c.json({ offers: offers.map((o) => ({ ...o, price_usdc: o.priceMicro ? fmtUsd(o.priceMicro) : undefined })) });
  });

  // ── quote: price, badge gate, CCD offer ───────────────────────────────────────────────

  app.post("/v1/quote", async (c) => {
    const parsed = QuoteBody.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: "bad request", issues: parsed.error.issues.map((i) => i.message) }, 400);
    const input = parsed.data;
    const offer = supplier.getOffer(input.offerId);
    if (!offer || offer.type !== input.type) return c.json({ error: "unknown offer for this type" }, 404);
    const phone = input.recipient?.phone ?? "";
    if (offer.type === "topup" && !/^\+?\d{8,15}$/.test(phone)) return c.json({ error: "recipient.phone required for a top-up" }, 400);
    if (!offer.priceMicro && !input.amount) return c.json({ error: "amount required for this offer" }, 400);
    const priceMicro = offer.priceMicro ?? Math.round(input.amount! * offer.microPerUnit!);

    // Counterparty trust. Checked AFTER pricing (the policy can be amount-gated) and BEFORE a quote exists.
    const presented = c.req.header(BADGE_HEADER) ?? input.agentBadge;
    let buyerTrust: TrustVerdict | undefined;
    if (trust && policy.mode !== "off" && presented !== undefined) buyerTrust = await trust.verify(presented);
    const gated = policy.mode === "require" && priceMicro > toMicro(policy.requireAboveUsd);
    if (gated && !buyerTrust?.ok) {
      return c.json({
        error: buyerTrust ? "buyer badge not accepted" : "a valid Verified-by-Concordium badge is required for this purchase",
        reason: buyerTrust?.reason ?? "missing_badge",
        issues: buyerTrust?.issues ?? [],
        howTo: `Send your badge in the ${BADGE_HEADER} header or the agentBadge field. See ${deps.base}/v1/trust`,
      }, buyerTrust && buyerTrust.reason !== "badge_invalid" && buyerTrust.reason !== "malformed_badge" ? 503 : 403);
    }

    const quoteId = id("q");
    db.insertQuote({
      quoteId, type: offer.type, offerId: offer.offerId, country: offer.country, brand: offer.brand, recipient: phone,
      priceMicro, expiresAt: Date.now() + ttl, buyerOwner: buyerTrust?.ok ? buyerTrust.owner : undefined,
    });
    const ccdOffer = deps.ccd && (CCD_PRODUCTS as readonly string[]).includes(offer.type) && priceMicro <= maxOrderMicro
      ? {
          network: deps.ccd.caip2, asset: "CCD", amount: formatCcd(ccdMicroFor(priceMicro, deps.ccd.usdPerCcd)),
          usd_per_ccd: deps.ccd.usdPerCcd, testnet: deps.ccd.network !== "mainnet", fees: "sponsored",
        }
      : undefined;
    // The same again in the stablecoin, when CCD_PLT_TOKEN is set: same products, ceiling and badge rules.
    const plt = deps.ccd?.plt;
    const pltOffer = ccdOffer && plt
      ? {
          network: deps.ccd!.caip2, asset: plt.tokenId, amount: formatUnits(unitsFor(priceMicro, plt.usdPerToken, plt.decimals), plt.decimals),
          usd_per_token: plt.usdPerToken, testnet: deps.ccd!.network !== "mainnet", fees: "sponsored",
        }
      : undefined;
    return c.json({
      quoteId, type: offer.type, offerId: offer.offerId, name: offer.name, price_usdc: fmtUsd(priceMicro),
      expires_at: new Date(Date.now() + ttl).toISOString(), pay: `POST ${deps.base}/v1/orders {"quoteId":"${quoteId}"}`,
      ...(ccdOffer ? { pay_ccd: ccdOffer } : {}),
      ...(pltOffer ? { pay_plt: pltOffer } : {}),
      ...(buyerTrust ? { buyer_trust: { ok: buyerTrust.ok, reason: buyerTrust.reason, owner: buyerTrust.owner, network: buyerTrust.network, checkedAt: buyerTrust.checkedAt } } : {}),
    });
  });

  // ── preflight: every refusal here happens before anything is signed or sponsored ──────

  const validQuote = (quoteId: unknown) => {
    if (typeof quoteId !== "string") return { ok: false as const, reason: "body.quoteId required — call POST /v1/quote first" };
    const q = db.getQuote(quoteId);
    if (!q) return { ok: false as const, reason: "unknown quoteId" };
    if (q.orderId) return { ok: false as const, reason: "quote already paid" };
    if (q.expiresAt < Date.now()) return { ok: false as const, reason: "quote expired — re-quote" };
    return { ok: true as const, q };
  };

  const preflight = async (quoteId: unknown, paymentHeader: string | undefined): Promise<{ abort: true; reason: string } | void> => {
    const v = validQuote(quoteId);
    if (!v.ok) return { abort: true, reason: v.reason };
    const p = paymentInfo(paymentHeader);
    if (!p) return; // unpaid request → the normal 402
    if (guard.has(p.replayKey)) return { abort: true, reason: "payment already used" };
    if (p.asset && p.asset.toUpperCase() !== deps.ccd?.plt?.tokenId.toUpperCase()) return { abort: true, reason: `${p.asset} is not accepted here` };
    if (!(CCD_PRODUCTS as readonly string[]).includes(v.q.type)) return { abort: true, reason: `${v.q.type} orders cannot be paid in CCD` };
    if (v.q.priceMicro > maxOrderMicro) return { abort: true, reason: `order exceeds the ${usd(maxOrderMicro)} limit for CCD payments` };
    // Identity binding: the account a badge proved at quote time must be the account that pays.
    const owner = v.q.buyerOwner;
    const requireOwner = policy.mode === "require" && v.q.priceMicro > toMicro(policy.requireAboveUsd);
    if (requireOwner && !owner) return { abort: true, reason: "a valid Verified-by-Concordium badge is required: re-quote with X-Agent-Badge" };
    if (owner && owner !== p.sender) return { abort: true, reason: "the badge on this quote belongs to a different account than the payer" };
  };

  // ── the paid route ────────────────────────────────────────────────────────────────────

  // Settlement happens INSIDE the payment middleware, after the handler. This outer
  // middleware sees the settled transaction and only then creates the order.
  app.use("/v1/orders", async (c, next) => {
    await next();
    const quoteId = c.get("pendingQuote");
    if (!quoteId) return;
    const settled = settledFromHeader(c.res.headers.get("PAYMENT-RESPONSE"));
    if (!settled) {
      if (c.res.status === 200) c.res = c.json({ error: "payment did not settle — no order was created and nothing was charged" }, 502);
      return;
    }
    const info = paymentInfo(c.req.header("PAYMENT-SIGNATURE") ?? c.req.header("X-PAYMENT"));
    guard.record(settled.txid);
    if (info) guard.record(info.replayKey); // burned only on a confirmed settlement
    const q = db.getQuote(quoteId)!;
    // A stablecoin payment's amount is inside CBOR: recompute it from the quote with the same integer
    // arithmetic the 402 was priced with, which the facilitator held the signed transfer to exactly.
    const plt = info?.asset ? deps.ccd?.plt : undefined;
    const order: OrderRow = {
      id: id("ord"), quoteId, status: "paid", type: q.type, offerId: q.offerId, country: q.country, brand: q.brand,
      recipientHash: q.recipient ? hashRecipient(q.recipient, pepper) : "", priceMicro: q.priceMicro,
      payer: settled.payer ?? info?.sender ?? "unknown", settlementTxid: settled.txid,
      network: settled.network ?? deps.ccd?.caip2 ?? "ccd", buyerOwner: q.buyerOwner ?? "",
      // What was paid is what the payer signed (the facilitator enforces equality with the requirement).
      paidAmount: plt
        ? unitsFor(q.priceMicro, plt.usdPerToken, plt.decimals).toString()
        : info?.amount ?? ccdMicroFor(q.priceMicro, deps.ccd?.usdPerCcd ?? 0.01).toString(),
      ...(plt ? { paidAsset: plt.tokenId } : {}),
      createdAt: new Date().toISOString(),
    };
    q.orderId = order.id;
    db.insertOrder(order);
    const settleHeader = c.res.headers.get("PAYMENT-RESPONSE");
    c.res = c.json(orderView(order), 202);
    if (settleHeader) c.res.headers.set("PAYMENT-RESPONSE", settleHeader);
    void fulfil(order.id);
  });

  if (deps.paymentMiddleware) {
    app.use("/v1/orders", deps.paymentMiddleware);
  } else if (deps.ccd) {
    const ccd = deps.ccd;
    const quoteIdOf = async (ctx: HTTPRequestContext): Promise<unknown> =>
      ((await (ctx.adapter as { getBody?: () => unknown | Promise<unknown> }).getBody?.()) as { quoteId?: unknown } | undefined)?.quoteId;
    const routes: RoutesConfig = {
      "POST /v1/orders": {
        accepts: [{
          scheme: "exact",
          network: ccd.caip2,
          payTo: ccd.payTo,
          price: async (ctx: HTTPRequestContext) => {
            const v = validQuote(await quoteIdOf(ctx));
            if (!v.ok) throw new Error(`unpayable quote: ${v.reason}`);
            return { amount: ccdMicroFor(v.q.priceMicro, ccd.usdPerCcd).toString(), asset: "CCD" };
          },
        }, ...(ccd.plt ? [{
          // The optional stablecoin (CCD_PLT_TOKEN), listed after CCD: same quote, its own disclosed rate, fees sponsored.
          scheme: "exact",
          network: ccd.caip2,
          payTo: ccd.payTo,
          price: async (ctx: HTTPRequestContext) => {
            const v = validQuote(await quoteIdOf(ctx));
            if (!v.ok) throw new Error(`unpayable quote: ${v.reason}`);
            return { amount: unitsFor(v.q.priceMicro, ccd.plt!.usdPerToken, ccd.plt!.decimals).toString(), asset: ccd.plt!.tokenId };
          },
        }] : [])],
        resource: `${deps.base}/v1/orders`,
        description: "Buy a mock eSIM or top-up for an AI agent, paid in CCD on Concordium with network fees sponsored. Body: {quoteId} from POST /v1/quote.",
        unpaidResponseBody: async (ctx) => {
          const q = db.getQuote(String(await quoteIdOf(ctx)));
          return { contentType: "application/json", body: q ? { quoteId: q.quoteId, price_usdc: fmtUsd(q.priceMicro) } : { error: "unknown quoteId" } };
        },
      },
    };
    // Our own facilitator, in-process, sponsoring the buyer's fees from the seller account (src/ccd.ts).
    const resourceServer = new x402ResourceServer(ccd.facilitator).register("ccd:*", new ExactConcordiumScheme());
    const httpServer = new x402HTTPResourceServer(resourceServer, routes);
    const hook: ProtectedRequestHook = async (ctx) => preflight(await quoteIdOf(ctx), ctx.paymentHeader ?? undefined);
    httpServer.onProtectedRequest(hook);
    app.use("/v1/orders", paymentMiddlewareFromHTTPServer(httpServer) as MiddlewareHandler);
  } else {
    app.use("/v1/orders", async (c, next) => (c.req.method === "POST" ? c.json({ error: "CCD settlement is not configured on this server (set CCD_ACCOUNT and CCD_KEY_FILE)" }, 503) : next()));
  }

  app.post("/v1/orders", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { quoteId?: unknown };
    const pre = await preflight(body.quoteId, c.req.header("PAYMENT-SIGNATURE") ?? c.req.header("X-PAYMENT"));
    if (pre) return c.json({ error: pre.reason }, 403);
    c.set("pendingQuote", String(body.quoteId));
    return c.json({ pending: true }); // replaced by the outer middleware once settled
  });

  app.get("/v1/orders/:id", (c) => {
    const o = db.getOrder(c.req.param("id"));
    return o ? c.json(orderView(o)) : c.json({ error: "unknown order" }, 404);
  });

  // ── fulfilment: goods, or the money back on Concordium ───────────────────────────────

  async function fulfil(orderId: string): Promise<void> {
    let o = db.getOrder(orderId)!;
    const offer = supplier.getOffer(o.offerId)!;
    const r = await supplier.purchase(o.id, offer, db.getQuote(o.quoteId)!.recipient);
    if (r.status === "delivered") {
      const receipt = sign(o, "delivered", r.supplierTxId, "");
      db.updateOrder(o.id, { status: "delivered", supplierTxId: r.supplierTxId, receiptJson: JSON.stringify(receipt) });
      log(`[order ${o.id}] delivered, paid ${paidText(o)} (${o.settlementTxid})`);
      return;
    }
    o = db.updateOrder(o.id, { status: "failed", supplierTxId: r.supplierTxId, error: r.error });
    if (!refunder) { db.updateOrder(o.id, { status: "refund_failed", error: `${r.error}; no refunder configured` }); return; }
    try {
      const txid = await refunder.send(o.id, o.payer, o.priceMicro, { network: o.network, paidAmount: o.paidAmount, asset: o.paidAsset });
      db.recordRefund(o.priceMicro);
      const receipt = sign(o, "refunded", r.supplierTxId, txid);
      db.updateOrder(o.id, { status: "refunded", refundTxid: txid, receiptJson: JSON.stringify(receipt) });
      log(`[order ${o.id}] supplier failed (${r.error}); refunded ${paidText(o)} (${txid})`);
    } catch (e) {
      db.updateOrder(o.id, { status: "refund_failed", error: `${r.error}; refund: ${(e as Error).message}` });
    }
  }

  function sign(o: OrderRow, status: "delivered" | "refunded", supplierTxId: string, refundTxid: string): Receipt {
    return signReceipt({
      order_id: o.id, status, product_type: o.type, offer_id: o.offerId, country: o.country, brand: o.brand,
      recipient_hash: o.recipientHash, amount_usdc: fmtUsd(o.priceMicro), payer: o.payer, settlement_txid: o.settlementTxid,
      supplier: supplier.name, supplier_tx_id: supplierTxId, refund_txid: refundTxid, issued_at: new Date().toISOString(),
      network: o.network, paid_asset: o.paidAsset ?? "CCD", paid_amount: o.paidAmount, buyer_badge_owner: o.buyerOwner,
    }, deps.receiptPrivateKey);
  }

  /** What an order paid, at its asset's decimals: 6 for CCD, the token's own for the stablecoin. */
  function paid(o: OrderRow) {
    const asset = o.paidAsset ?? "CCD";
    const decimals = !o.paidAsset ? 6 : deps.ccd?.plt && deps.ccd.plt.tokenId.toUpperCase() === asset.toUpperCase() ? deps.ccd.plt.decimals : undefined;
    return { asset, amount: decimals === undefined ? undefined : formatUnits(o.paidAmount, decimals), atomic: o.paidAmount };
  }
  const paidText = (o: OrderRow) => { const p = paid(o); return `${p.amount ?? `${p.atomic} atomic`} ${p.asset}`; };

  function orderView(o: OrderRow) {
    const net = deps.ccd?.network ?? "testnet";
    return {
      orderId: o.id, status: o.status, type: o.type, offerId: o.offerId, price_usdc: fmtUsd(o.priceMicro),
      network: o.network, paid: paid(o),
      payer: o.payer, buyer_badge_owner: o.buyerOwner || undefined,
      settlement_txid: o.settlementTxid, settlement_url: ccdExplorerTx(o.settlementTxid, net),
      ...(o.refundTxid ? { refund_txid: o.refundTxid, refund_url: ccdExplorerTx(o.refundTxid, net) } : {}),
      ...(o.error ? { error: o.error } : {}),
      status_url: `${deps.base}/v1/orders/${o.id}`,
      terminal: ["delivered", "refunded", "refund_failed"].includes(o.status),
      ...(o.receiptJson ? { receipt: JSON.parse(o.receiptJson) as Receipt } : {}),
    };
  }

  app.onError((err, c) => {
    console.error(err);
    return c.json({ error: "internal error" }, 500);
  });

  return app;
}
