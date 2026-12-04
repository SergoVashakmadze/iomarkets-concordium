// Register Topup as an agent on the Concordium TESTNET registry and pin its card.
//
//   pnpm concordium register           # dry run: simulates CIS-8004.register, sends nothing
//   pnpm concordium register --send    # sends it; prints the minted token id + badge
//   pnpm concordium card <tokenId>     # writes src/assets/concordium-agent-card.json, prints its sha256
//   pnpm concordium pin <tokenId>      # dry run: fetches the SERVED card, simulates setAgentURI
//   pnpm concordium pin <tokenId> --send
//   pnpm concordium show <tokenId>     # on-chain record + Concordium's own verdict on the badge
//
// Environment (nothing secret is ever defaulted or logged):
//   CONCORDIUM_ACCOUNT    your testnet account address (public)
//   CONCORDIUM_KEY_FILE   path to a file holding the account's signing key: 64 hex chars, or the
//                         JSON exported by the Concordium wallet. A FILE, never an env value.
//   CONCORDIUM_CARD_URL   where the pinned card is served
//                         (default https://iomarkets.app/.well-known/concordium-agent-card.json)
//
// Order matters, because the badge is derived from the token the registry mints:
//   1. register (card URL only, no hash)  →  token id + badge
//   2. card <tokenId>                     →  writes the card that embeds the badge; deploy it
//   3. pin <tokenId>                      →  pins the SHA-256 of the card AS SERVED
// Re-run step 3 whenever the card file changes; a mismatch makes the badge invalid.
//
// TESTNET ONLY. An identity on the Concordium testnet is not a real-world verification, and
// nothing printed here should be described as "a verified human" — see the card description.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import * as sdk from "@concordium/web-sdk";
import * as dapp from "@concordium/rust-bindings/dapp";
import { badgeFor, cardHashHex } from "../src/concordium-badge.js";

const GRPC = "https://grpc.testnet.concordium.com";
const REGISTRY = { index: 12802n, subindex: 0n };
const CIS8 = { index: 12801n, subindex: 0n };
const CHAIN = "ccd:4221332d34e1694168c2a0c0b3fd0f27";
const VERIFY_HOST = "https://agent-registry-mcp.concordium.com";
const buyerMode = process.argv.includes("--buyer");
// Both cards are static files served by Topup itself as exact bytes (the on-chain hash needs that).
// The repo is private, so GitHub raw is not an option for hosting either.
const CARD_FILE = new URL(buyerMode ? "../src/assets/concordium-demo-buyer-card.json" : "../src/assets/concordium-agent-card.json", import.meta.url);

const args = process.argv.slice(2);
const cmd = args[0];
const send = args.includes("--send");
const positional = args.slice(1).filter((a) => !a.startsWith("--"));
/** Parameter.fromBuffer wants a plain ArrayBuffer, not a Node Buffer view. */
const toAB = (b: Buffer): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const die = (m: string): never => { console.error(`error: ${m}`); process.exit(1); };

const cardUrl = process.env.CONCORDIUM_CARD_URL
  ?? (buyerMode ? "https://iomarkets.app/.well-known/concordium-demo-buyer-card.json" : "https://iomarkets.app/.well-known/concordium-agent-card.json");
const client = new sdk.ConcordiumGRPCWebClient(GRPC, 20000);
const contract = sdk.ContractAddress.create(REGISTRY.index, REGISTRY.subindex);
const CN = sdk.ContractName.fromString("CIS-8004");

// ── schema: taken from the module actually deployed at the registry, not from a file in someone's repo ──
let schemaHex: string | undefined;
async function schema(): Promise<string> {
  if (schemaHex) return schemaHex;
  const info = await client.getInstanceInfo(contract);
  const src = Buffer.from((await client.getModuleSource(info.sourceModule)).source);
  const uleb = (buf: Buffer, off: number): [number, number] => { let r = 0, s = 0, i = off; for (;;) { const x = buf[i++]; r |= (x & 0x7f) << s; if (!(x & 0x80)) break; s += 7; } return [r, i]; };
  let off = 8;
  while (off < src.length) {
    const id = src[off]; const [size, p] = uleb(src, off + 1); const end = p + size;
    if (id === 0) {
      const [nlen, q] = uleb(src, p);
      if (src.subarray(q, q + nlen).toString("utf8") === "concordium-schema") return (schemaHex = src.subarray(q + nlen, end).toString("hex"));
    }
    off = end;
  }
  return die("registry module has no concordium-schema section");
}
const ser = async (fn: string, json: unknown) => Buffer.from(dapp.serializeReceiveContractParameters(JSON.stringify(json), await schema(), "CIS-8004", fn, 0, true), "hex");
const de = async (fn: string, rv: sdk.ReturnValue.Type) => JSON.parse(dapp.deserializeReceiveReturnValue(Buffer.from(sdk.ReturnValue.toBuffer(rv)).toString("hex"), await schema(), "CIS-8004", fn, 0, true));

// ── account ──
function account() {
  const address = process.env.CONCORDIUM_ACCOUNT ?? die("set CONCORDIUM_ACCOUNT");
  return { address, addr: sdk.AccountAddress.fromBase58(address) };
}
function signingKey(): string {
  const f = process.env.CONCORDIUM_KEY_FILE ?? die("set CONCORDIUM_KEY_FILE (a file path; keys never go in env)");
  if (!existsSync(f)) die(`key file not found: ${f}`);
  const raw = readFileSync(f, "utf8").trim();
  const hex = /^[0-9a-fA-F]{64}$/.test(raw) ? raw : /"signKey"\s*:\s*"([0-9a-fA-F]{64})"/.exec(raw)?.[1];
  return hex ?? die("key file is neither 64 hex chars nor a wallet export containing a signKey");
}

/** Simulate; with --send, sign, send and wait for finalization. Returns the finalized summary JSON. */
async function call(fn: string, json: unknown, label: string): Promise<string | undefined> {
  const { addr } = account();
  const parameter = sdk.Parameter.fromBuffer(toAB(await ser(fn, json)));
  const method = sdk.ReceiveName.fromString(`CIS-8004.${fn}`);
  const sim = await client.invokeContract({ contract, method, parameter, invoker: addr, amount: sdk.CcdAmount.zero() });
  if (sim.tag !== "success") return die(`${label}: the registry would reject this call: ${JSON.stringify(sim, (_k, v) => (typeof v === "bigint" ? String(v) : v))}`);
  const energy = sim.usedEnergy;
  console.log(`${label}: simulation OK, ~${energy} energy`);
  if (!send) { console.log("dry run: nothing sent. Add --send to submit."); return undefined; }

  const nonce = (await client.getNextAccountNonce(addr)).nonce;
  const tx: sdk.AccountTransaction = {
    type: sdk.AccountTransactionType.Update,
    header: { expiry: sdk.TransactionExpiry.fromDate(new Date(Date.now() + 10 * 60_000)), nonce, sender: addr },
    payload: { amount: sdk.CcdAmount.zero(), address: contract, receiveName: method, message: parameter, maxContractExecutionEnergy: sdk.Energy.create(BigInt(energy.value) + 2000n) },
  };
  const sig = await sdk.signTransaction(tx, sdk.buildBasicAccountSigner(signingKey()));
  const hash = await client.sendAccountTransaction(tx, sig);
  const hex = sdk.TransactionHash.toHexString(hash);
  console.log(`${label}: sent ${hex}, waiting for finalization…`);
  const fin = await client.waitForTransactionFinalization(hash, 180_000);
  const j = JSON.stringify(fin, (_k, v) => (typeof v === "bigint" ? String(v) : v));
  if (/"transactionType":"failed"/.test(j)) die(`${label}: rejected on-chain: ${j.match(/"rejectReason":\{[^}]*\}/)?.[0] ?? "see explorer"}`);
  console.log(`${label}: finalized. https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=${hex}`);
  return j;
}

async function agentOf(tokenId: string) {
  const hex = Buffer.alloc(8);
  hex.writeBigUInt64LE(BigInt(tokenId));
  const res = await client.invokeContract({ contract, method: sdk.ReceiveName.fromString("CIS-8004.agentOf"), parameter: sdk.Parameter.fromBuffer(toAB(await ser("agentOf", hex.toString("hex")))) });
  if (res.tag !== "success" || !res.returnValue) return die(`agentOf failed for token ${tokenId}`);
  return de("agentOf", res.returnValue);
}

async function main() {
  switch (cmd) {
    case "register": {
      const { address } = account();
      console.log(`registering ${address} on <${REGISTRY.index},${REGISTRY.subindex}> (testnet), agent_uri=${cardUrl}`);
      const j = await call("register", { agent_uri: { Some: [cardUrl] }, metadata_hash: { None: null }, external_reference: { None: null }, initial_metadata: [] }, "register");
      if (!j) return;
      // The registry mints an 8-byte little-endian token id; its events carry it as [len=08][8 bytes].
      const m = j.match(/"events":\["(?:fe|f0|f5)08([0-9a-f]{16})/);
      if (!m) return die("registered, but could not read the minted token id from the events: find it on ccdscan and run `show <tokenId>`");
      const tokenId = Buffer.from(m[1], "hex").readBigUInt64LE(0).toString();
      const badge = badgeFor(REGISTRY, tokenId);
      console.log(`\ntoken id : ${tokenId}\nbadge    : ${badge}\n\nnext: pnpm concordium card ${tokenId}   (then deploy, then: pnpm concordium pin ${tokenId} --send)`);
      console.log(`set CONCORDIUM_BADGE=${badge} on the server to advertise it in the live agent card and /v1/trust.`);
      return;
    }
    case "card": {
      const tokenId = positional[0] ?? die("usage: card <tokenId>");
      const { address } = account();
      const badge = badgeFor(REGISTRY, tokenId);
      const base = buyerMode ? "https://iomarkets.app" : cardUrl.replace(/\/\.well-known\/.*$/, "");
      // One JSON document that is both an ERC-8004 registration file and an A2A card (Concordium Agent Card spec).
      const card = {
        type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
        name: buyerMode ? "IoMarkets Demo Buyer Agent" : "IoMarkets Topup",
        description: buyerMode
          ? "DEMO ONLY: a buyer agent for the IoMarkets Topup demonstration. It presents its Verified-by-Concordium badge when quoting and pays in CCD over x402; Topup binds the badge owner to the paying account. Registered on the Concordium TESTNET registry; a testnet identity is not a real-world verification."
          : "DEMO ONLY: payments are switched off and nothing can be bought. Real-world checkout for AI agents: eSIMs and mobile top-ups paid per order in USDC over x402, with ed25519-signed delivery receipts and automatic refunds. Registered on the Concordium TESTNET registry; a testnet identity is not a real-world verification.",
        image: `${base}/brand/logo.webp`,
        services: buyerMode ? [] : [{ name: "web", endpoint: `${base}/agent.md` }],
        x402Support: true,
        active: true,
        registrations: [{ agentId: Number(tokenId), agentRegistry: `${CHAIN}:${REGISTRY.index}.${REGISTRY.subindex}` }],
        protocolVersion: "0.3.0",
        provider: { organization: "IoMarkets", url: base },
        version: "0.2.12",
        documentationUrl: `${base}/agent.md`,
        capabilities: {
          extensions: [{
            uri: "https://docs.concordium.com/a2a-extensions/concordium-badge/v1",
            description: "Verified by Concordium: this agent is registered in the Concordium CIS-8004 registry (testnet).",
            required: false,
            params: {
              tokenAddress: `${CHAIN}/cis-2:${badge}`,
              owner: { account: `${CHAIN}:${address}` },
              contracts: { cis8004: `${CHAIN}:${REGISTRY.index}.${REGISTRY.subindex}`, cis8: `${CHAIN}:${CIS8.index}.${CIS8.subindex}` },
              verify: "Resolve tokenAddress via the CIS-8004 registry: agent_of(token_id) must be Active, owner must match, and SHA-256 of this card must equal metadata_hash.",
              verification: { service: "Concordium Agent Registry", verifyUrl: `${VERIFY_HOST}/v1/check-badge/${badge}?network=testnet`, mcp: `${VERIFY_HOST}/mcp`, docs: "https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/concordium-badge.html" },
            },
          }],
        },
        defaultInputModes: ["application/json"],
        defaultOutputModes: ["application/json"],
        skills: buyerMode
          ? [{ id: "buy-with-ccd", name: "Buy goods in CCD", description: "Quotes with a badge, pays over x402 on Concordium, verifies the signed receipt.", tags: ["buyer", "x402", "concordium"] }]
          : [{ id: "buy-esim", name: "Buy a travel eSIM", description: "See documentationUrl.", tags: ["esim", "x402"] }],
      };
      const text = JSON.stringify(card, null, 2) + "\n";
      writeFileSync(CARD_FILE, text);
      console.log(`wrote ${buyerMode ? "src/assets/concordium-demo-buyer-card.json" : "src/assets/concordium-agent-card.json"}\nsha256 ${cardHashHex(Buffer.from(text))}\nbadge  ${badge}\n\nDeploy this file, confirm ${cardUrl} serves it byte-for-byte, then run: pnpm concordium pin ${tokenId} --send`);
      return;
    }
    case "pin": {
      const tokenId = positional[0] ?? die("usage: pin <tokenId> [--send]");
      const res = await fetch(cardUrl, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) die(`${cardUrl} answered HTTP ${res.status}: deploy the card first`);
      const served = Buffer.from(await res.arrayBuffer()); // exact bytes, never re-serialised
      const hash = cardHashHex(served);
      const local = existsSync(CARD_FILE) ? cardHashHex(readFileSync(CARD_FILE)) : undefined;
      if (local && local !== hash) die(`the served card (${hash}) differs from the card file (${local}): deploy first`);
      const tid = Buffer.alloc(8); tid.writeBigUInt64LE(BigInt(tokenId));
      console.log(`pinning sha256 ${hash} for token ${tokenId}`);
      const j = await call("setAgentURI", { token_id: tid.toString("hex"), agent_uri: { Some: [cardUrl] }, metadata_hash: { Some: [[...Buffer.from(hash, "hex")]] } }, "setAgentURI");
      if (j) console.log(`\nverify: pnpm concordium show ${tokenId}`);
      return;
    }
    case "show": {
      const tokenId = positional[0] ?? die("usage: show <tokenId>");
      const badge = badgeFor(REGISTRY, tokenId);
      console.log("badge:", badge);
      console.log("on-chain:", JSON.stringify(await agentOf(tokenId), null, 1));
      const v = await (await fetch(`${VERIFY_HOST}/v1/check-badge/${badge}?network=testnet`)).json() as { badge_valid?: boolean; issues?: string[] };
      console.log(`Concordium's verdict: badge_valid=${v.badge_valid} issues=${JSON.stringify(v.issues ?? [])}`);
      return;
    }
    default:
      die("commands: register [--send] | card <tokenId> | pin <tokenId> [--send] | show <tokenId>");
  }
}
main().catch((e) => die(e instanceof Error ? e.message : String(e)));
