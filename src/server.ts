// Start the demo server. Configuration is environment only; keys are read from FILES, never env values.
//
//   PORT                      default 3999
//   PUBLIC_BASE_URL           default http://127.0.0.1:$PORT
//   RECEIPT_KEY_FILE          hex ed25519 key that signs receipts (pnpm gen-key). Absent = a fresh key per run.
//   CCD_ENABLED=true          settle orders in CCD on Concordium
//   CCD_ACCOUNT               the seller account: payTo, fee sponsor and refund sender
//   CCD_KEY_FILE              that account's signing key: 64 hex chars, or the Concordium wallet's JSON export
//   CCD_NETWORK               testnet (default) | mainnet (also needs CCD_ALLOW_MAINNET=true)
//   CCD_USD_PER_CCD           the disclosed fixed rate, default 0.01
//   CCD_MAX_ORDER_USD         default 25
//   CCD_REFUND_DAILY_CAP_USD  default 100
//   CCD_PLT_TOKEN             optional stablecoin offered beside CCD, e.g. EUDemo (empty = off). Allow-listed
//                             tokens need the issuer to list both accounts; decimals are read from the chain
//   CCD_PLT_USD_PER_TOKEN     its disclosed fixed rate, default 1
//   TRUST_MODE                off (default) | optional | require
//   TRUST_REQUIRE_ABOVE_USD   with require: only orders above this need a badge (default 0 = all)
//   CONCORDIUM_BADGE          the seller's own badge, shown live-verified on /v1/trust
import { existsSync, readFileSync } from "node:fs";
import { serve } from "@hono/node-server";
import { buildDemoApp } from "./app.js";
import { buildCcd, fetchTokenDecimals, type CcdNetwork, type CcdRuntime, type PltOffer } from "./ccd.js";
import { Db } from "./db.js";
import { generateKeypair } from "./receipt.js";
import { parseTrustMode } from "./trust.js";

const env = (k: string, d = "") => (process.env[k] ?? d).trim();
const num = (k: string, d: number) => {
  const v = Number(env(k, String(d)));
  if (!Number.isFinite(v)) throw new Error(`env ${k} is not a number`);
  return v;
};

/** A key file: 64 hex chars, or a Concordium wallet export containing a signKey. */
function readKey(file: string, what: string): string {
  if (!file) throw new Error(`${what}: set the *_KEY_FILE path (keys never go in env)`);
  if (!existsSync(file)) throw new Error(`${what}: key file not found: ${file}`);
  const raw = readFileSync(file, "utf8").trim();
  const hex = /^[0-9a-fA-F]{64}$/.test(raw) ? raw : /"signKey"\s*:\s*"([0-9a-fA-F]{64})"/.exec(raw)?.[1];
  if (!hex) throw new Error(`${what}: ${file} is neither 64 hex chars nor a wallet export containing a signKey`);
  return hex;
}

const port = num("PORT", 3999);
const base = env("PUBLIC_BASE_URL", `http://127.0.0.1:${port}`).replace(/\/$/, "");
const db = new Db();

let receiptPrivateKey: string;
if (env("RECEIPT_KEY_FILE")) receiptPrivateKey = readKey(env("RECEIPT_KEY_FILE"), "RECEIPT_KEY_FILE");
else {
  receiptPrivateKey = generateKeypair().privateKey;
  console.warn("RECEIPT_KEY_FILE not set: signing receipts with a fresh key for this run only");
}

let ccd: CcdRuntime | undefined;
if (env("CCD_ENABLED") === "true") {
  const network: CcdNetwork = env("CCD_NETWORK", "testnet") === "mainnet" ? "mainnet" : "testnet";
  if (network === "mainnet" && env("CCD_ALLOW_MAINNET") !== "true") throw new Error("CCD_NETWORK=mainnet needs CCD_ALLOW_MAINNET=true");
  const account = env("CCD_ACCOUNT");
  if (!account) throw new Error("CCD_ENABLED=true needs CCD_ACCOUNT (the seller / sponsor / refund account)");
  let plt: PltOffer | undefined;
  const token = env("CCD_PLT_TOKEN");
  if (token) {
    const decimals = await fetchTokenDecimals(network, token).catch((e: Error) => {
      throw new Error(`CCD_PLT_TOKEN=${token}: token not found on Concordium ${network} (${e.message})`);
    });
    plt = { tokenId: token, decimals, usdPerToken: num("CCD_PLT_USD_PER_TOKEN", 1) };
  }
  ccd = buildCcd({
    network, account, key: readKey(env("CCD_KEY_FILE"), "CCD_KEY_FILE"), usdPerCcd: num("CCD_USD_PER_CCD", 0.01),
    db, refundDailyCapUsd: num("CCD_REFUND_DAILY_CAP_USD", 100), notePrefix: "iomarkets-concordium-demo", plt,
  });
}

const trustPolicy = { mode: parseTrustMode(env("TRUST_MODE", "off")), requireAboveUsd: num("TRUST_REQUIRE_ABOVE_USD", 0) };
const app = buildDemoApp({
  base, receiptPrivateKey, ccd, db, trustPolicy, ownBadge: env("CONCORDIUM_BADGE") || undefined, maxOrderUsd: num("CCD_MAX_ORDER_USD", 25),
});

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`demo listening on ${base} (port ${info.port}) ccd=${ccd ? `${ccd.network} @ $${ccd.usdPerCcd}/CCD${ccd.plt ? ` + ${ccd.plt.tokenId} @ $${ccd.plt.usdPerToken}` : ""}, payTo ${ccd.payTo}` : "off"} trust=${trustPolicy.mode}`);
});
