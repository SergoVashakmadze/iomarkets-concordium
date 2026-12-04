# IoMarkets Topup on Concordium

An AI agent buys a real-world good (a travel eSIM, a phone top-up) and pays in **CCD on Concordium over x402**, with **network fees sponsored** by the seller. The seller only deals with a buyer whose **Verified-by-Concordium badge** belongs to the account that pays. Every order ends in an ed25519-signed receipt that names the Concordium transactions, and a failed order is **refunded in CCD on-chain**.

This repo is the Concordium part of [IoMarkets Topup](https://iomarkets.app), published for the Concordium Trusted Agents hackathon. The production service is not here. This repo has the modules it runs, unchanged, plus a small standalone server and a mock supplier, so the whole flow runs on your machine against the Concordium testnet.

**[Live demo](https://sergovashakmadze.github.io/iomarkets-concordium/)** (badge checks run live against Concordium's testnet registry, no login) · **[Video, 2:54](https://youtu.be/DW991gCuyOE)** · **[Slides](https://sergovashakmadze.github.io/iomarkets-concordium/slides/)**

**Read first: [docs/CONCORDIUM.md](docs/CONCORDIUM.md)**. It covers what was built, the testnet identities, every on-chain transaction, and the known limits.

> Demo only. Payments on the production site are switched off. Everything here runs on the **Concordium testnet** with a mock supplier. A testnet identity is a throwaway: this does not claim a verified human stands behind either agent. It shows the mechanism working end to end.

## The flow

```
agent                                   seller (this server)                 Concordium
  │ POST /v1/quote  x-agent-badge ──▶    TrustGate ── check-badge ──────────▶  agent registry <12802,0>
  │                                      owner account recorded on the quote
  │ ◀── price in USD + CCD
  │ POST /v1/orders  (no payment) ──▶    402: pay N CCD to <seller>, ccd:4221…
  │ sign a SPONSORED transfer
  │ POST /v1/orders  PAYMENT-SIGNATURE ▶ preflight: badge owner == payer?
  │                                      in-process x402 facilitator ─────────▶ sponsor-signs, submits, finalizes
  │ ◀── 202 order + settlement tx
  │                                      supplier delivers ─▶ receipt v3 (signed)
  │                                      supplier fails ───▶ CCD refund with memo ─▶ on-chain
  │ GET /v1/orders/:id ◀── status, receipt, ccdscan links
```

## What is where

| Piece | File | What it does |
|---|---|---|
| Badge trust | [`src/trust.ts`](src/trust.ts) | Fail-closed client for Concordium's `check-badge` service. Validates the badge format before it touches a URL, caches only real verdicts, and treats every outage as a refusal. `TRUST_MODE=off\|optional\|require`. |
| Badge encoding | [`src/concordium-badge.ts`](src/concordium-badge.ts) | Badge = Base58Check of `0x02 ‖ ULEB128(index) ‖ ULEB128(subindex) ‖ token_id`, checked against real registry badges. SHA-256 of the card's served bytes. |
| CCD settlement | [`src/ccd.ts`](src/ccd.ts) | USD to CCD at a disclosed fixed rate (integer maths, rounded up). Our own x402 facilitator from the official `@x402/concordium`, sponsoring the buyer's gas. CCD refunder (memo carries the order id; daily cap). On-chain finalization check. |
| Identity binding | [`src/app.ts`](src/app.ts) (`preflight`) | A CCD payment is refused unless the badge owner on the quote is the paying account, before anything is signed or sponsored. |
| Receipts | [`src/receipt.ts`](src/receipt.ts) | v3 receipts sign the network, asset, amount and badge owner. |
| Buyer agent | [`scripts/ccd-buy.ts`](scripts/ccd-buy.ts), [`src/client/paying-ccd.ts`](src/client/paying-ccd.ts) | Quote with a badge, pay in CCD under a hard budget, poll, then verify the receipt and both transactions on-chain. |
| Registry tooling | [`scripts/concordium.ts`](scripts/concordium.ts) | Register an agent on the CIS-8004 registry, build its card, pin the card's hash, show Concordium's verdict. Dry-run by default. |
| Agent cards | [`src/assets/`](src/assets) | The two cards whose hashes are pinned on-chain, served as exact bytes. |
| Demo server | [`src/app.ts`](src/app.ts), [`src/server.ts`](src/server.ts) | Standalone. In-memory store and a mock supplier ([`src/supplier.ts`](src/supplier.ts)). |

**Contracts.** We wrote no smart contract. We integrate with Concordium's own **CIS-8004 agent registry** at `<12802,0>` on testnet (`register`, `setAgentURI`, `agentOf`). `scripts/concordium.ts` reads the parameter schema from the module that is actually deployed there, rather than from a copy, and simulates every call before sending it.

`src/trust.ts`, `src/ccd.ts`, `src/receipt.ts`, `src/concordium-badge.ts`, `src/client/paying-ccd.ts` and both scripts are byte-for-byte the production files. `src/refunds.ts` and `src/payments.ts` are trimmed copies with the Algorand half removed. `src/app.ts`, `src/server.ts`, `src/db.ts` and `src/supplier.ts` are written for this repo.

## Run it locally

Needs Node 22.5+ and pnpm.

```bash
pnpm install
pnpm test          # 48 tests: badge trust, encoding, pricing, binding, refunds, receipts, exact-byte cards
pnpm typecheck
```

### 1. The trust gate on its own (no accounts needed)

```bash
TRUST_MODE=require CONCORDIUM_BADGE=JyP9XxqCmcTCra3LnNHSN pnpm start
```

```bash
curl -s localhost:3999/v1/trust                     # seller badge, verified live against Concordium's registry

# no badge: refused (403 missing_badge)
curl -s -XPOST localhost:3999/v1/quote -H 'content-type: application/json' \
  -d '{"type":"esim","offerId":"mock-esim-in-5gb-30d"}'

# the demo buyer's badge: verified, and its owner account is bound to the quote
curl -s -XPOST localhost:3999/v1/quote -H 'content-type: application/json' \
  -H 'x-agent-badge: JyP9Y8gY9qwZKhBN49Jdg' -d '{"type":"esim","offerId":"mock-esim-in-5gb-30d"}'
```

### 2. The full purchase on testnet

You need two testnet accounts, because the facilitator refuses to sponsor its own transfers. Create both in the Concordium Browser Wallet on testnet and fund them from the wallet's testnet faucet. One is the **seller** (receives CCD, sponsors fees, sends refunds). The other is the **buyer**. Put each account's signing key (64 hex characters) in its own file (`chmod 600`). Keys are only ever read from files, never from env values.

```bash
pnpm gen-key receipt.key

RECEIPT_KEY_FILE=receipt.key CCD_ENABLED=true \
CCD_ACCOUNT=<seller address> CCD_KEY_FILE=<seller key file> \
TRUST_MODE=optional pnpm start
```

```bash
# an eSIM, delivered
CCD_BUYER=<buyer address> CCD_BUYER_KEY_FILE=<buyer key file> \
API_URL=http://127.0.0.1:3999 BUY_BUDGET_CCD=1000 pnpm ccd-buy --esim IN

# a top-up the mock operator rejects (number ends in 0000): refunded in CCD, order id in the memo
CCD_BUYER=<buyer address> CCD_BUYER_KEY_FILE=<buyer key file> \
API_URL=http://127.0.0.1:3999 pnpm ccd-buy --type topup --offer mock-in-jio-airtime --phone +919876540000 --amount 100
```

The buyer prints the quote, the payment, the order status, whether the receipt signature is valid, and whether the settlement (and refund) are finalized on-chain, with ccdscan links.

**Paying in a stablecoin (optional, off by default):** start the server with `CCD_PLT_TOKEN=<token id>` (and `CCD_PLT_USD_PER_TOKEN`, a disclosed fixed rate, default 1). The quote then carries a `pay_plt` block, the 402 lists the token after CCD, and `pnpm ccd-buy --esim IN --asset <token id>` pays in it (budget `BUY_BUDGET_TOKENS`, default 25). The order, the v3 receipt and any refund name the token, and a refund goes back in the token with the order id in the memo. The token's decimals are read from the chain at start-up. For an allow-listed token such as the EUDemo testnet euro, **both** accounts must be on the issuer's list. Only the issuer can add them, and ours are not on it yet, so this path is tested off-chain but has not settled on testnet.

**Badge binding with your own agent:** register the buyer account as an agent (`CONCORDIUM_ACCOUNT=… CONCORDIUM_KEY_FILE=… pnpm concordium register --send`, then `card` and `pin`; see the header of `scripts/concordium.ts`). Start the server with `TRUST_MODE=require` and pass `AGENT_BADGE=<your badge>` to `ccd-buy`. A badge whose owner is not the paying account is refused at payment, and nothing is charged.

## Already on testnet

These transactions were made by the production build of the same code (hashes and explorer links are in [docs/CONCORDIUM.md](docs/CONCORDIUM.md#verified-on-chain-testnet)):

- an eSIM paid with 754 CCD and delivered, with a valid v3 receipt;
- the badge-bound order in `TRUST_MODE=require`: no badge refused at quote; the seller's badge presented by the buyer refused at payment; the buyer's own badge cleared both gates;
- a failed top-up refunded in CCD with the order id in the memo;
- both agents registered on `<12802,0>` (tokens 1240 and 1249), and both badges pass every `check-badge` check.

## Path to mainnet

The code already has the switch: `CCD_NETWORK=mainnet` refuses to start without an explicit `CCD_ALLOW_MAINNET=true`. What going live needs, in order:

1. **Register both agents on the mainnet registry**, with owner accounts backed by real Concordium identities. That is what turns the badge from "a registered testnet party" into "a verified, answerable party".
2. **Settle in a stablecoin, not CCD at a fixed rate.** `@x402/concordium` already settles protocol-level tokens (PLTs) with sponsored fees, and this repo already has the stablecoin path behind a flag (below). A euro or dollar PLT replaces the disclosed demo rate without changing the flow.
3. **Connect the real suppliers.** The production service already has real eSIM and top-up supplier integrations, built for its USDC-on-Algorand path. CCD orders would reuse them, limited to goods that cannot move money onward (no payouts or gift cards).
4. **Reopen payments on the production service.** They are off pending licensing, a penetration test and audits. That gate applies to every network, Concordium included.

## Limits, stated plainly

- Fixed, disclosed rate (`CCD_USD_PER_CCD`), not a market price: testnet CCD has no value.
- The stablecoin option (`CCD_PLT_TOKEN`) has not settled on testnet: EUDemo's issuer has not allow-listed our accounts.
- CCD orders are limited to top-ups and eSIMs, capped by `CCD_MAX_ORDER_USD`.
- A badge shows that a registered party is answerable for an agent. It does not prove the agent behaves well, and it is not a sanctions or KYC check (production keeps separate controls for those).
- The demo server keeps everything in memory. The mock supplier delivers instantly and fails on purpose for numbers ending in `0000`.

## Licence

[Apache-2.0](LICENSE). Copyright 2026 Sergo Vashakmadze (IoMarkets); see [NOTICE](NOTICE).
