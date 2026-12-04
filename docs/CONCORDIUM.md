# Concordium Trusted Agents hackathon: IoMarkets Topup

**One line:** an agent buys a real-world good (a travel eSIM, a phone top-up), pays in **CCD on Concordium** with network fees sponsored, and the seller only deals with a buyer whose **Verified-by-Concordium badge** is owned by the account that is paying. Everything is signed, on-chain and refundable.

> **Demo only.** Payments on the production site are switched off. Everything below runs on the **Concordium testnet** with a mock supplier. A testnet identity is a throwaway: this entry does **not** claim a verified human stands behind either agent. It shows the mechanism working end to end.

## What was built

| Piece | Where | What it does |
|---|---|---|
| Badge verification | `src/trust.ts` | Fail-closed client for Concordium's public `check-badge` service. Format-checks the badge before it touches a URL, caches only real verdicts, treats every outage as a refusal. |
| Quote gate | `POST /v1/quote` | `TRUST_MODE=off\|optional\|require`; badge in `X-Agent-Badge`. A verified badge records its **owner account** on the quote. |
| CCD settlement | `src/ccd.ts`, `src/app.ts` | The 402 lists Algorand USDC **and** Concordium CCD. We run our own x402 facilitator (official `@x402/concordium`) and sponsor the buyer's gas. |
| Identity binding | `makePreflight` | A CCD payment is refused unless the badge owner on the quote is the paying account. Nobody can quote with someone else's badge and pay from their own wallet. |
| Receipts | `src/receipt.ts` | **v3** signs network, asset, amount and badge owner. v1/v2 (Algorand) are unchanged. |
| Refunds | `src/ccd.ts` | A failed order is refunded in CCD on Concordium, with the order id in an on-chain memo, under a daily cap. |
| Registration tooling | `scripts/concordium.ts` | Registers an agent on the testnet registry, builds its card, pins the card hash. Dry-run by default. |
| Buyer | `scripts/ccd-buy.ts` | What an agent runs: quote with badge, pay in CCD, poll, verify the receipt and the transactions on-chain. |

## Testnet identities (all public)

| | Account | Registry token | Badge |
|---|---|---|---|
| Seller (Topup) | `4EZo6mjG2Tz79Pxn3xU69Cao5pPSZ9AKDoB9R53v1So7gcKVEz` | 1240 | `JyP9XxqCmcTCra3LnNHSN` |
| Demo buyer | `3m2r8mcDcrju1sfpZNZsr75zCxasBJMwgXSGwGE8xU88TQ87em` | 1249 | `JyP9Y8gY9qwZKhBN49Jdg` |

Both agent cards are served by Topup as exact bytes: `/.well-known/concordium-agent-card.json` (seller) and `/.well-known/concordium-demo-buyer-card.json` (buyer).

Registry: `<12802,0>`, chain `ccd:4221332d34e1694168c2a0c0b3fd0f27`. Check any badge yourself:
`https://agent-registry-mcp.concordium.com/v1/check-badge/<badge>?network=testnet`

## Verified on-chain (testnet)

- **eSIM order:** 754 CCD, delivered, v3 receipt valid, settlement finalized.
  `98f4933597f59da5158267176bf1b5be181c0fb921ee256293f3cfa58f51df8d`
- **Badge-bound order (`TRUST_MODE=require`):** no badge, no quote (403 `missing_badge`); the seller's badge presented by the buyer verified but was refused at payment ("different account than the payer"), nothing charged; the buyer's own badge cleared both gates: 754 CCD, delivered, receipt carries the badge owner, settlement
  `6172cd4cbcf918f95d89bf04bb1b703a80a3610a97ebc6964224c42c3603d4dd`.
- **Failed top-up, refunded in CCD** with memo `iomarkets.app refund ord_a459…`:
  settlement `6b47c070bd38f07af523f694a1ec0cd3e937a3656cc26b9123748beb40942f42`, refund `65e26cb846bb4900ce703cc78a3b31cb8a46e9568a66218417ca941d68761751`.
- Registration transactions: seller `de2b8819d1b8358a1231f5e383d2c9f1b0233283d9ff93eb0158f4e71f0adf06`, buyer `0662398a6225298512fbb0924ae5e7afb11804abb6833bbf5ea4a193fb074e06`.

(View any of these at `https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=<hash>`.)

**Badge conformance, checked 2026-11-18:** both badges return `badge_valid`, `extension_conformant` and `verification_present` all true with no issues from
`https://agent-registry-mcp.concordium.com/v1/check-badge/<badge>?network=testnet`. Nothing to change on the cards.

**EUDemo (built behind a flag, off; waiting on the issuer).** EUDemo is a testnet euro stablecoin issued as a protocol-level token (PLT) with an allow list. The allow-list page asks the
Concordium Browser Wallet for a zero-knowledge proof that the account holder's nationality is in the EU (statement `AttributeInSet` on `nationality`), then adds the
account to the list and sends it tokens. `@x402/concordium` 2.30 already settles PLT transfers with sponsored fees, so CCD could be swapped for (or joined by) EUDemo,
which removes the made-up CCD rate. Because the token is allow-listed, **both** the seller and the buyer accounts must be on the list. Status on 2026-11-18: neither
account is on the list and both hold 0 EUDemo.

The self-service proof is not open to us: the team is not EU-based, and making a test identity with a false nationality would fake the very check this hackathon is
about. We have asked Concordium to add both accounts to the list. The list is set by the issuer through a token update on the PLT, with no
self-serve route, so the stablecoin path sits behind a flag and CCD stays the default.

**What the flag does (`CCD_PLT_TOKEN`, empty = off).** Set to a token id (`EUDemo`), the 402 lists a third option in that token, after CCD,
at `CCD_PLT_USD_PER_TOKEN` (a disclosed fixed rate). Decimals come from the chain at start-up. The same products, cap and badge binding apply. The
order and its v3 receipt name the token, a failed order is refunded in the token (TokenUpdate transfer, order id in the memo, allow list and
balance validated before signing), and a payment in any other token is refused before settlement. Tested with a stand-in facilitator; **not
yet settled on testnet**, because that needs both accounts on the list.

## Run the demo yourself

See the [README](../README.md#run-it-locally).

## Honest limits

- **Fixed, disclosed rate** (`CCD_USD_PER_CCD`), not a market price: testnet CCD has no value.
- The stablecoin option (`CCD_PLT_TOKEN`) has not settled on testnet: EUDemo's issuer has not allow-listed our accounts.
- CCD orders are limited to top-ups and eSIMs, capped at `CCD_MAX_ORDER_USD`. No payouts, bills or vouchers over CCD.
- A badge shows a registered party is answerable for an agent. It does not prove the agent behaves, and it is not a sanctions or KYC check; those controls (`src/compliance.ts`, `src/sanctions.ts`) are unchanged.
- The public ledger's volume figure is labelled USDC and would include CCD orders if CCD were ever enabled on the production instance.

## 90-second video script

1. **0:00** "Agents are starting to spend money. Who is answerable when one does?" Show `iomarkets.app/v1/trust` and the seller's badge verifying live on Concordium's registry.
2. **0:15** Run `pnpm ccd-buy --esim IN` *without* a badge against a `require` server: refused. "No accountable owner, no sale."
3. **0:30** Run it with the buyer's badge: quote shows the CCD price and the verified owner, payment goes through, **fees sponsored**, delivered, receipt valid, transaction finalized. Open it on ccdscan.
4. **1:00** Failing top-up: supplier rejects, **refund in CCD** with the order id in the memo. Open the refund on ccdscan.
5. **1:15** Show a payment from a *different* account than the badge owner being refused. "The badge is bound to the wallet that pays."
6. **1:25** Close on the limits: testnet, demo only, no claim of a verified human.
