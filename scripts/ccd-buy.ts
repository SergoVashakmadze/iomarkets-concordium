// The end-to-end CCD buyer: what an agent on Concordium does, in one command.
//
//   CCD_BUYER=<address> CCD_BUYER_KEY_FILE=~/.config/concordium/payer.key \
//   [AGENT_BADGE=<Verified-by-Concordium badge>] [API_URL=http://127.0.0.1:3000] \
//     pnpm ccd-buy --esim IN
//     pnpm ccd-buy --type topup --offer mock-in-jio-airtime --phone +919876543210 --amount 100
//     pnpm ccd-buy --esim IN --asset EUDemo     (pay in the server's stablecoin, if it offers one)
//
// Flow: quote (with badge, if any) → pay in CCD over x402 (fees sponsored) → poll → verify the signed receipt.
// TESTNET unless the server says otherwise: the script refuses to spend above BUY_BUDGET_CCD (default 500),
// or, with --asset, above BUY_BUDGET_TOKENS whole tokens (default 25).
import { readFileSync } from "node:fs";
import { makeCcdPayingFetch } from "../src/client/paying-ccd.js";
import { parseArgs } from "../src/client/buy-args.js";
import { verifyReceipt, type Receipt } from "../src/receipt.js";
import { checkCcdTx } from "../src/ccd.js";

const argv = parseArgs(process.argv.slice(2));
const arg = (k: string) => argv.get(k)?.[0];
const API = (process.env.API_URL ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const buyer = process.env.CCD_BUYER ?? (() => { throw new Error("set CCD_BUYER (your Concordium account address)"); })();
const keyFile = process.env.CCD_BUYER_KEY_FILE ?? (() => { throw new Error("set CCD_BUYER_KEY_FILE (a file; keys never go in env)"); })();
const key = readFileSync(keyFile, "utf8").trim();
const budgetCcd = BigInt(Math.round(Number(process.env.BUY_BUDGET_CCD ?? "500") * 1e6));
const badge = process.env.AGENT_BADGE;
const j = async (r: Response) => { const t = await r.text(); try { return JSON.parse(t); } catch { return { raw: t }; } };
const log = (...a: unknown[]) => console.log(...a);

const asset = arg("asset");
const payIn = !asset || asset.toUpperCase() === "CCD" ? undefined : asset;

// 1. quote
const body = arg("esim")
  ? (async () => {
      const cat = await j(await fetch(`${API}/v1/catalog?type=esim&country=${arg("esim")}&limit=1`));
      const offer = cat.offers?.[0]; if (!offer) throw new Error(`no eSIM offer for ${arg("esim")}`);
      return { type: "esim", offerId: offer.offerId };
    })()
  : Promise.resolve({
      type: arg("type") ?? "topup", offerId: arg("offer"),
      recipient: arg("phone") ? { phone: arg("phone") } : {}, amount: arg("amount") ? Number(arg("amount")) : undefined,
    });
const qres = await fetch(`${API}/v1/quote`, {
  method: "POST", headers: { "content-type": "application/json", ...(badge ? { "x-agent-badge": badge } : {}) },
  body: JSON.stringify(await body),
});
const quote = await j(qres);
if (!qres.ok) throw new Error(`quote refused (${qres.status}): ${JSON.stringify(quote)}`);
log(`quote ${quote.quoteId}: $${quote.price_usdc}`, quote.pay_ccd ? `= ${quote.pay_ccd.amount} CCD (@ $${quote.pay_ccd.usd_per_ccd}/CCD, ${quote.pay_ccd.testnet ? "testnet" : "MAINNET"})` : "(no CCD offer)");
if (quote.buyer_trust) log(`badge: ${quote.buyer_trust.ok ? "VERIFIED" : "not accepted"} (${quote.buyer_trust.reason})${quote.buyer_trust.owner ? ` owner ${quote.buyer_trust.owner}` : ""}`);
if (!quote.pay_ccd) throw new Error("this quote cannot be paid in CCD (server not on Concordium, product not eligible, or over the CCD limit)");
if (payIn && quote.pay_plt?.asset?.toUpperCase() !== payIn.toUpperCase()) throw new Error(`this server does not offer ${payIn} (offers: ${quote.pay_plt?.asset ?? "CCD only"})`);
if (payIn) log(`  = ${quote.pay_plt.amount} ${quote.pay_plt.asset} (@ $${quote.pay_plt.usd_per_token}/token)`);
// The budget is in the chosen asset's smallest units; the token's decimals are read off the quoted amount.
const decimals = payIn ? (String(quote.pay_plt.amount).split(".")[1] ?? "").length : 6;
const cap = payIn ? BigInt(Math.round(Number(process.env.BUY_BUDGET_TOKENS ?? "25") * 10 ** decimals)) : budgetCcd;
const pay = makeCcdPayingFetch({ address: buyer, key }, { capMicroCcd: cap, ...(payIn ? { asset: payIn } : {}) });

// 2. pay
const res = await pay(`${API}/v1/orders`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ quoteId: quote.quoteId }) });
const order = await j(res);
if (res.status !== 202) throw new Error(`payment failed (${res.status}): ${JSON.stringify(order)}`);
log(`paid: order ${order.orderId}, ${order.paid?.amount} ${order.paid?.asset ?? "CCD"}, tx ${order.settlement_txid}\n  ${order.settlement_url}`);

// 3. poll to terminal
let o = order;
for (let i = 0; i < 60 && !["delivered", "refunded", "refund_failed"].includes(o.status); i++) {
  await new Promise((r) => setTimeout(r, 2000));
  o = await j(await fetch(`${API}/v1/orders/${order.orderId}`));
}
log(`status: ${o.status}`, o.refund_url ? `\n  refund ${o.refund_url}` : "");

// 4. verify the receipt: signature, then the transactions on chain
if (o.receipt) {
  const r = o.receipt as Receipt;
  const pubkey = (await j(await fetch(`${API}/v1/pubkey`))).public_key as string;
  log(`receipt v${r.payload.v}: signature ${verifyReceipt(r, pubkey) ? "VALID" : "INVALID"} (server key ${pubkey.slice(0, 12)}…)`);
  const net = quote.pay_ccd.testnet ? "testnet" : "mainnet";
  const s = await checkCcdTx(r.payload.settlement_txid, net);
  log(`settlement on-chain: ${s.ok ? "OK" : "NOT CONFIRMED"} (${s.detail})`);
  if (r.payload.refund_txid) { const f = await checkCcdTx(r.payload.refund_txid, net); log(`refund on-chain: ${f.ok ? "OK" : "NOT CONFIRMED"} (${f.detail})`); }
}
log(`spent: ${Number(pay.spentMicroCcd()) / 10 ** decimals} ${payIn ?? "CCD"} (sponsored fees: 0)`);
