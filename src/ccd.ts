// Concordium as a second settlement network, beside Algorand.
//
// WHAT THIS ADDS. The order flow was Algorand-only: x402 USDC in, an on-chain USDC refund
// out. This module supplies the Concordium halves of the same three jobs:
//
//   1. PRICE   — a USD quote becomes a CCD amount at a disclosed fixed rate (no oracle).
//   2. SETTLE  — an in-process x402 facilitator built from @x402/concordium, with our own
//                account as the fee SPONSOR. Buyers pay the quoted CCD and nothing for gas.
//                Piotr (Concordium): "you should be able to run it yourself".
//   3. REFUND  — a failed order sends the CCD back from the same account, with the order id
//                in an on-chain memo, under the same per-day ceiling as Algorand refunds.
//
//   4. STABLECOIN (optional, CCD_PLT_TOKEN) — the same three jobs for a protocol-level token such as
//                EUDemo, offered beside CCD. @x402/concordium already settles PLT transfers with
//                sponsored fees; this adds the price, the record of which asset was paid, and a
//                refund in that token. Allow-listed tokens need the issuer to list both accounts,
//                so the flag stays off until they are, and CCD is never displaced.
//
// SCOPE, ON PURPOSE: TESTNET unless CCD_ALLOW_MAINNET=true, orders capped at CCD_MAX_ORDER_USD,
// product types limited to those that cannot move money onward (see CCD_PRODUCTS in app.ts).
// A testnet CCD has no market value, so the fixed rate is a demonstration device, and every
// surface that mentions it says so. The Algorand path is untouched and remains the default.

import * as sdk from "@concordium/web-sdk";
import { x402Facilitator } from "@x402/core/facilitator";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements, SettleResponse, SupportedResponse, VerifyResponse } from "@x402/core/types";
import { ExactConcordiumScheme as FacilitatorScheme } from "@x402/concordium/exact/facilitator";
import {
  CONCORDIUM_MAINNET_CAIP2,
  CONCORDIUM_TESTNET_CAIP2,
  getConcordiumGrpcUrl,
  parseGrpcUrl,
  toConcordiumFacilitatorSigner,
} from "@x402/concordium";
import { DailyCap, type Refunder, type RefundContext } from "./refunds.js";
import type { Db } from "./db.js";

export type CcdNetwork = "mainnet" | "testnet";

export const caip2Of = (n: CcdNetwork) => (n === "mainnet" ? CONCORDIUM_MAINNET_CAIP2 : CONCORDIUM_TESTNET_CAIP2);
export const isCcdNetwork = (caip2: string | undefined): boolean => typeof caip2 === "string" && caip2.startsWith("ccd:");

/** The fetch-based gRPC-web endpoint, for reads and for the refund wallet's own transactions. */
const grpcWebUrl = (n: CcdNetwork) => (n === "mainnet" ? "https://grpc.mainnet.concordium.software" : "https://grpc.testnet.concordium.com");

// ── pricing ──────────────────────────────────────────────────────────────────────────────

/** micro-USD per whole CCD, as an integer. Throws on a rate that would divide by zero or overflow sense. */
export function rateMicro(usdPerCcd: number): bigint {
  const r = Math.round(usdPerCcd * 1_000_000);
  if (!Number.isFinite(usdPerCcd) || r < 1) throw new Error(`CCD_USD_PER_CCD must be at least 0.000001, got ${usdPerCcd}`);
  return BigInt(r);
}

/**
 * Micro-CCD owed for a price quoted in micro-USD, rounded UP so the seller never undercharges
 * by a rounding step. Integer arithmetic throughout: a float here would make the amount the
 * buyer signs differ from the amount the facilitator checks (the check is strict equality).
 */
export function ccdMicroFor(usdMicro: number, usdPerCcd: number): bigint {
  return unitsFor(usdMicro, usdPerCcd, 6);
}

/**
 * Smallest units of an asset with `decimals` places, for a price in micro-USD at a fixed USD-per-whole-unit
 * rate. Rounded UP, integer only, for the same strict-equality reason as ccdMicroFor (which is this at 6).
 */
export function unitsFor(usdMicro: number, usdPerUnit: number, decimals: number): bigint {
  if (!Number.isInteger(usdMicro) || usdMicro <= 0) throw new Error("bad price");
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new Error(`bad token decimals ${decimals}`);
  const r = rateMicro(usdPerUnit);
  return (BigInt(usdMicro) * 10n ** BigInt(decimals) + r - 1n) / r;
}

/** Smallest units as a decimal string with `decimals` places ("131.000000" for 131 CCD). */
export const formatUnits = (units: bigint | number | string, decimals: number): string => {
  const m = BigInt(units);
  if (decimals === 0) return m.toString();
  const one = 10n ** BigInt(decimals);
  return `${m / one}.${(m % one).toString().padStart(decimals, "0")}`;
};

export const formatCcd = (micro: bigint | number | string): string => formatUnits(micro, 6);

/** Asset names are case-insensitive on the wire: "CCD", "ccd" and "" all mean the native coin. */
export const isNativeCcd = (asset: string | undefined | null): boolean => !asset || asset.toUpperCase() === "CCD";

// ── the optional stablecoin (PLT) ────────────────────────────────────────────────────────

/** A protocol-level token offered beside CCD. Present only when CCD_PLT_TOKEN is set. */
export interface PltOffer {
  /** Token id as the chain knows it, e.g. "EUDemo". Compared case-insensitively. */
  tokenId: string;
  /** Read from the chain at boot, never configured: a wrong value would misprice every order. */
  decimals: number;
  /** Disclosed fixed rate, USD per whole token. */
  usdPerToken: number;
}

/** The token's decimals, from the chain. Throws if the token does not exist on this network. */
export async function fetchTokenDecimals(network: CcdNetwork, tokenId: string): Promise<number> {
  const client = new sdk.ConcordiumGRPCWebClient(grpcWebUrl(network), 20_000, { timeout: 15_000 });
  const info = await client.getTokenInfo(sdk.TokenId.fromString(tokenId));
  return info.state.decimals;
}

// ── facilitator (settlement) ─────────────────────────────────────────────────────────────

/**
 * A FacilitatorClient that is a plain in-process object. `x402ResourceServer` accepts several
 * clients and routes each payment to the one that supports its network, so the existing
 * HTTP facilitator keeps Algorand and this one takes `ccd:*` — no second service to run.
 */
export class InProcessFacilitatorClient implements FacilitatorClient {
  constructor(private readonly f: x402Facilitator) {}
  verify(p: PaymentPayload, r: PaymentRequirements): Promise<VerifyResponse> { return this.f.verify(p, r); }
  settle(p: PaymentPayload, r: PaymentRequirements): Promise<SettleResponse> { return this.f.settle(p, r); }
  async getSupported(): Promise<SupportedResponse> { return this.f.getSupported() as unknown as SupportedResponse; }
}

export interface CcdRuntime {
  network: CcdNetwork;
  caip2: ReturnType<typeof caip2Of>;
  payTo: string;
  usdPerCcd: number;
  /** The stablecoin offered beside CCD, if CCD_PLT_TOKEN is set. */
  plt?: PltOffer;
  facilitator: InProcessFacilitatorClient;
  refunder: CcdRefunder;
}

/** Decimals of the asset an order on this runtime was paid in: 6 for CCD, the token's own for the PLT. */
export function decimalsOf(asset: string | undefined | null, ccd: Pick<CcdRuntime, "plt"> | undefined): number {
  if (isNativeCcd(asset)) return 6;
  if (ccd?.plt && ccd.plt.tokenId.toUpperCase() === asset!.toUpperCase()) return ccd.plt.decimals;
  throw new Error(`unknown asset ${asset}`);
}

export function buildCcd(opts: {
  network: CcdNetwork; account: string; key: string; usdPerCcd: number; db: Db; refundDailyCapUsd: number; notePrefix?: string;
  plt?: PltOffer;
}): CcdRuntime {
  const caip2 = caip2Of(opts.network);
  const [host, port] = parseGrpcUrl(getConcordiumGrpcUrl(caip2));
  const signer = toConcordiumFacilitatorSigner(opts.account, sdk.buildBasicAccountSigner(opts.key), { host, port, useTls: true, network: caip2 });
  const f = new x402Facilitator().register(caip2, new FacilitatorScheme({ signer }));
  return {
    network: opts.network,
    caip2,
    payTo: opts.account,
    usdPerCcd: opts.usdPerCcd,
    ...(opts.plt ? { plt: opts.plt } : {}),
    facilitator: new InProcessFacilitatorClient(f),
    refunder: new CcdRefunder(opts.network, opts.account, opts.key, opts.db, Math.round(opts.refundDailyCapUsd * 1_000_000), opts.notePrefix),
  };
}

// ── refunds ──────────────────────────────────────────────────────────────────────────────

/**
 * Sends what an order paid back to the payer, in the asset it was paid in: CCD, or the PLT named in
 * the refund context (a token transfer, memo carrying the order id, exactly like the CCD refund). Sends are serialised (one nonce at a time) and
 * counted against a per-UTC-day ceiling in USD terms, exactly like AlgorandRefunder.
 * The REFUND pays its own network fee, so the account must keep a CCD balance for gas.
 */
export class CcdRefunder implements Refunder {
  private readonly client: sdk.ConcordiumGRPCWebClient;
  private readonly sender: sdk.AccountAddress.Type;
  private readonly signer: sdk.AccountSigner;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly cap: DailyCap;

  constructor(
    network: CcdNetwork, private readonly account: string, key: string, db: Db, dailyCapUsdMicro: number,
    private readonly notePrefix = "iomarkets.app",
  ) {
    this.client = new sdk.ConcordiumGRPCWebClient(grpcWebUrl(network), 20_000);
    this.sender = sdk.AccountAddress.fromBase58(account);
    this.signer = sdk.buildBasicAccountSigner(key);
    // Sent-today is read from the refunds table, which stores USD micro for every network.
    this.cap = new DailyCap(dailyCapUsdMicro, () => db.refundsSentTodayMicro());
  }

  address(): string { return this.account; }

  send(orderId: string, payer: string, amountMicro: number, ctx?: RefundContext): Promise<string> {
    const run = this.queue.then(() => this.sendOne(orderId, payer, amountMicro, ctx), () => this.sendOne(orderId, payer, amountMicro, ctx));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async sendOne(orderId: string, payer: string, usdMicro: number, ctx?: RefundContext): Promise<string> {
    if (!Number.isInteger(usdMicro) || usdMicro <= 0) throw new Error("bad refund amount");
    if (!ctx?.paidAmount || !/^\d+$/.test(ctx.paidAmount)) throw new Error("order has no recorded paid amount — refund manually");
    const units = BigInt(ctx.paidAmount);
    this.cap.reserve(usdMicro);
    try {
      const to = sdk.AccountAddress.fromBase58(payer); // throws on a malformed address: nothing sent
      if (!isNativeCcd(ctx.asset)) return await this.sendToken(orderId, to, ctx.asset!, units);
      const ccdMicro = units;
      const nonce = (await this.client.getNextAccountNonce(this.sender)).nonce;
      const tx: sdk.AccountTransaction = {
        type: sdk.AccountTransactionType.TransferWithMemo,
        header: { expiry: sdk.TransactionExpiry.fromDate(new Date(Date.now() + 10 * 60_000)), nonce, sender: this.sender },
        payload: { amount: sdk.CcdAmount.fromMicroCcd(ccdMicro), toAddress: to, memo: memoOf(`${this.notePrefix} refund ${orderId}`) },
      };
      const sig = await sdk.signTransaction(tx, this.signer);
      const hash = await this.client.sendAccountTransaction(tx, sig);
      const fin = await this.client.waitForTransactionFinalization(hash, 120_000);
      if (JSON.stringify(fin, (_k, v) => (typeof v === "bigint" ? String(v) : v)).includes('"transactionType":"failed"')) {
        throw new Error("refund transaction was rejected on-chain");
      }
      return sdk.TransactionHash.toHexString(hash);
    } catch (e) {
      this.cap.release(usdMicro); // nothing moved, so it must not count against the day
      throw e;
    }
  }


  /**
   * A PLT refund: an unsponsored TokenUpdate transfer from our account, paying its own CCD fee. Decimals
   * come from the chain (Token.fromId), and `validate` checks the allow list and our balance before
   * anything is signed, so a refund the issuer would reject fails here, with nothing sent.
   */
  private async sendToken(orderId: string, to: sdk.AccountAddress.Type, tokenId: string, units: bigint): Promise<string> {
    const token = await sdk.Token.fromId(this.client, sdk.TokenId.fromString(tokenId));
    const amount = sdk.TokenAmount.create(units, token.info.state.decimals);
    const memo = sdk.CborMemo.fromString(`${this.notePrefix} refund ${orderId}`);
    const hash = await sdk.Token.transfer(token, this.sender, { recipient: to, amount, memo }, this.signer,
      { expiry: sdk.TransactionExpiry.fromDate(new Date(Date.now() + 10 * 60_000)) }, { autoScale: false, validate: true });
    const fin = await this.client.waitForTransactionFinalization(hash, 120_000);
    if (JSON.stringify(fin, (_k, v) => (typeof v === "bigint" ? String(v) : v)).includes('"transactionType":"failed"')) {
      throw new Error("token refund transaction was rejected on-chain");
    }
    return sdk.TransactionHash.toHexString(hash);
  }
}

/** A transaction memo in Concordium's standard encoding: CBOR, wrapped in a DataBlob. */
function memoOf(text: string): sdk.DataBlob {
  const b = sdk.CborMemo.toCBOR(sdk.CborMemo.fromString(text));
  return new sdk.DataBlob(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer);
}

// ── verification (for receipts) ──────────────────────────────────────────────────────────

export interface CcdTxCheck { ok: boolean; finalized: boolean; detail: string }

/** Is this transaction finalized and successful on Concordium? Never throws: a lookup failure is `ok:false`. */
export async function checkCcdTx(hashHex: string, network: CcdNetwork, client?: sdk.ConcordiumGRPCWebClient): Promise<CcdTxCheck> {
  try {
    if (!/^[0-9a-f]{64}$/i.test(hashHex)) return { ok: false, finalized: false, detail: "not a transaction hash" };
    const c = client ?? new sdk.ConcordiumGRPCWebClient(grpcWebUrl(network), 20_000, { timeout: 15_000 });
    const st = await c.getBlockItemStatus(sdk.TransactionHash.fromHexString(hashHex));
    const json = JSON.stringify(st, (_k, v) => (typeof v === "bigint" ? String(v) : v));
    const finalized = st.status === "finalized";
    if (st.status === "received") return { ok: false, finalized: false, detail: "received, not yet in a block" };
    const failed = json.includes('"transactionType":"failed"') || json.includes('"outcome":"reject"');
    return { ok: finalized && !failed, finalized, detail: failed ? "transaction was rejected on-chain" : finalized ? "finalized" : `status ${st.status}` };
  } catch (e) {
    return { ok: false, finalized: false, detail: `lookup failed: ${(e as Error).message}` };
  }
}

/** A CCD transaction's explorer page. */
export const ccdExplorerTx = (hash: string, network: CcdNetwork) =>
  `https://${network === "mainnet" ? "" : "testnet."}ccdscan.io/?dcount=1&dentity=transaction&dhash=${hash}`;
