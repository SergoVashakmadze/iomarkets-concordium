// A fetch that pays in CCD on Concordium. Mirror of paying.ts for the other rail: on 402 it picks the
// Concordium option out of `accepts`, signs a SPONSORED transfer (the buyer pays no gas), retries with the
// signature header. Carries a budget in micro-CCD so an agent can never overspend by accident.

import * as sdk from "@concordium/web-sdk";
import { x402Client } from "@x402/core/client";
import { x402HTTPClient } from "@x402/core/http";
import { ExactConcordiumScheme } from "@x402/concordium/exact/client";

export class CcdBudgetExceededError extends Error {
  readonly name = "CcdBudgetExceededError";
}

export interface CcdPayingFetch {
  (input: string | URL, init?: RequestInit): Promise<Response>;
  spentMicroCcd(): bigint;
}

export function makeCcdPayingFetch(
  account: { address: string; key: string },
  opts: { capMicroCcd: bigint; maxPerCallMicroCcd?: bigint },
): CcdPayingFetch {
  const signer = { accountAddress: sdk.AccountAddress.fromBase58(account.address), signer: sdk.buildBasicAccountSigner(account.key) };
  const perCall = opts.maxPerCallMicroCcd ?? opts.capMicroCcd;

  // The SDK's own `spendControls` are turned OFF, deliberately. They cap in "$" over assets the SDK knows
  // are USD-pegged and reject everything else by default, so CCD is refused outright ("All payment
  // requirements were rejected by spendControls"). The budget is enforced here instead, in the asset's own
  // atomic units, in two layers like paying.ts: a policy (which offers are acceptable at all) and a
  // pre-creation hook (the running total).
  const core = x402Client.fromConfig({ schemes: [{ network: "ccd:*", client: new ExactConcordiumScheme(signer) }], spendControls: false });
  core.registerPolicy((_v, reqs) => reqs.filter((r) => r.asset === "CCD" && BigInt(r.amount) <= perCall));

  let spent = 0n;
  let refusal: string | undefined;
  core.onBeforePaymentCreation(async (ctx) => {
    const price = BigInt(ctx.selectedRequirements.amount);
    if (spent + price > opts.capMicroCcd) {
      refusal = `budget cap: ${price} would exceed ${opts.capMicroCcd} (spent ${spent})`;
      return { abort: true, reason: refusal };
    }
    return;
  });
  const http = new x402HTTPClient(core);

  const payingFetch = (async (input: string | URL, init?: RequestInit) => {
    const first = await fetch(input, init);
    if (first.status !== 402) return first;
    const required = http.getPaymentRequiredResponse((n) => first.headers.get(n), await first.json().catch(() => undefined));
    let payload;
    try {
      refusal = undefined;
      payload = await http.createPaymentPayload(required);
    } catch (e) {
      if (refusal) throw new CcdBudgetExceededError(refusal);
      if (!required.accepts?.some((r) => r.asset === "CCD" && BigInt(r.amount) <= perCall)) {
        throw new CcdBudgetExceededError(`no CCD offer within the per-call limit of ${perCall} micro-CCD (offers: ${required.accepts?.map((r) => `${r.network}/${r.asset}/${r.amount}`).join(", ")})`);
      }
      throw e;
    }
    const res = await fetch(input, { ...init, headers: { ...(init?.headers as Record<string, string> ?? {}), ...http.encodePaymentSignatureHeader(payload) } });
    const authorized = (payload as { accepted?: { amount?: string } }).accepted?.amount;
    if (authorized && res.headers.get("PAYMENT-RESPONSE")) {
      try {
        const settle = http.getPaymentSettleResponse((n) => res.headers.get(n));
        if (settle?.success) spent += BigInt(authorized);
      } catch { /* unreadable settle header: don't guess */ }
    }
    return res;
  }) as CcdPayingFetch;
  payingFetch.spentMicroCcd = () => spent;
  return payingFetch;
}
