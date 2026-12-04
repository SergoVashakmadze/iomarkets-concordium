// Counterparty trust via the "Verified by Concordium" badge.
//
// WHAT THIS IS. A badge is the short Base58Check form of an agent's CIS-8004 token
// address on Concordium. Concordium runs a public, unauthenticated REST service that
// checks one against the chain: agent registered, status Active, owner is a Concordium
// account, and the agent card fetched from the registered URI hashes to the on-chain
// commitment. We call that service instead of embedding the Concordium SDK: it is one
// GET, it adds no dependency to a repo that sells things for money, and the verdict is
// the same one Concordium publishes.
//
//   GET https://agent-registry-mcp.concordium.com/v1/check-badge/{badge}?network=testnet
//
// The badge is chain-agnostic: this service settles in USDC on Algorand and can still
// ask "is a verified human answerable for the agent on the other end?".
//
// WHAT IT IS NOT. A badge shows a registered, verified party is answerable for the
// agent. It does not show the agent behaves well, and it is not a sanctions or KYC
// check. compliance.ts / sanctions.ts remain the gates for that.
//
// FAIL CLOSED. Every path that is not a clean "badge_valid: true" is a refusal, with a
// distinct `reason` so the caller can tell "this badge is bad" from "we could not check".
// An outage of Concordium's service must never turn into "everyone is trusted".

export type Network = "mainnet" | "testnet";

export const DEFAULT_REGISTRY_URL = "https://agent-registry-mcp.concordium.com";

export type TrustReason =
  | "ok"
  | "malformed_badge"
  | "badge_invalid" // the service answered and said no (see `issues`)
  | "unreachable" // network error / timeout
  | "bad_response"; // non-2xx or unparseable: we could not get a verdict

export interface TrustVerdict {
  ok: boolean;
  reason: TrustReason;
  badge: string;
  network: Network;
  /** Concordium account that owns the agent, when the service reported one. */
  owner?: string;
  tokenId?: number;
  /** The failed checks / issues the service listed, verbatim. */
  issues: string[];
  /** ISO time of the underlying lookup (cached verdicts keep their original time). */
  checkedAt: string;
}

export interface TrustOptions {
  registryUrl?: string;
  network?: Network;
  timeoutMs?: number;
  /** How long a verdict is reused. Revocation can lag by this much. */
  cacheTtlMs?: number;
  /** Test seam. */
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * Base58 alphabet, bounded length. The badge goes into a URL path, so it is validated
 * hard rather than escaped: a short Base58Check string has no business containing
 * anything else, and a long one is not a badge (a 50-char string is an account address, which the
 * service also accepts but answers with a different shape).
 */
const BADGE_RE = /^[1-9A-HJ-NP-Za-km-z]{16,32}$/;

export function isWellFormedBadge(s: unknown): s is string {
  return typeof s === "string" && BADGE_RE.test(s);
}

interface CheckBadgeResponse {
  badge_valid?: unknown;
  issues?: unknown;
  token_id?: unknown;
  on_chain?: { owner_account?: unknown; status?: unknown };
  checks?: Record<string, unknown>;
}

export class TrustGate {
  private readonly registryUrl: string;
  readonly network: Network;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly cache = new Map<string, { until: number; verdict: TrustVerdict }>();
  private static readonly MAX_CACHE = 2_000;

  constructor(opts: TrustOptions = {}) {
    this.registryUrl = (opts.registryUrl ?? DEFAULT_REGISTRY_URL).replace(/\/$/, "");
    this.network = opts.network ?? "testnet";
    this.timeoutMs = opts.timeoutMs ?? 5_000;
    this.cacheTtlMs = opts.cacheTtlMs ?? 5 * 60_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  async verify(badge: unknown): Promise<TrustVerdict> {
    const checkedAt = () => new Date(this.now()).toISOString();
    if (!isWellFormedBadge(badge)) {
      return { ok: false, reason: "malformed_badge", badge: typeof badge === "string" ? badge.slice(0, 80) : "", network: this.network, issues: [], checkedAt: checkedAt() };
    }

    const hit = this.cache.get(badge);
    if (hit && hit.until > this.now()) return hit.verdict;

    const url = `${this.registryUrl}/v1/check-badge/${badge}?network=${this.network}`;
    let verdict: TrustVerdict;
    try {
      const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(this.timeoutMs), headers: { accept: "application/json" } });
      if (res.status >= 400 && res.status < 500) {
        // The service understood the request and rejected the badge (unknown token,
        // wrong network, not a CIS-8004 address). That is a verdict about the badge.
        const msg = await res.json().then((j: { message?: unknown }) => (typeof j.message === "string" ? j.message : "")).catch(() => "");
        return { ok: false, reason: "badge_invalid", badge, network: this.network, issues: [msg || `registry rejected the badge (HTTP ${res.status})`], checkedAt: checkedAt() };
      }
      if (!res.ok) {
        // 5xx: we could not get a verdict. Refused, and never cached.
        return { ok: false, reason: "bad_response", badge, network: this.network, issues: [`registry answered HTTP ${res.status}`], checkedAt: checkedAt() };
      }
      const body = (await res.json()) as CheckBadgeResponse;
      verdict = this.interpret(badge, body, checkedAt());
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      const reason: TrustReason = e instanceof SyntaxError ? "bad_response" : "unreachable";
      return { ok: false, reason, badge, network: this.network, issues: [timedOut ? "registry timed out" : "registry unreachable"], checkedAt: checkedAt() };
    }

    // Cache real verdicts only (valid or definitively invalid), never an outage.
    if (this.cache.size >= TrustGate.MAX_CACHE) this.cache.clear();
    this.cache.set(badge, { until: this.now() + this.cacheTtlMs, verdict });
    return verdict;
  }

  private interpret(badge: string, body: CheckBadgeResponse, checkedAt: string): TrustVerdict {
    const issues = Array.isArray(body.issues) ? body.issues.filter((x): x is string => typeof x === "string") : [];
    const owner = typeof body.on_chain?.owner_account === "string" ? body.on_chain.owner_account : undefined;
    const tokenId = typeof body.token_id === "number" ? body.token_id : undefined;
    // `badge_valid` must be exactly true AND the on-chain status Active AND no issues.
    // Belt and braces: if the service ever drops a field, we do not wave the badge through.
    const valid = body.badge_valid === true && body.on_chain?.status === "Active" && issues.length === 0;
    if (typeof body.badge_valid !== "boolean") {
      return { ok: false, reason: "bad_response", badge, network: this.network, issues: ["registry response had no badge_valid"], checkedAt };
    }
    return {
      ok: valid,
      reason: valid ? "ok" : "badge_invalid",
      badge,
      network: this.network,
      owner,
      tokenId,
      issues,
      checkedAt,
    };
  }
}

/** Where a request may carry the buyer's badge: header first, then body field. */
export const BADGE_HEADER = "x-agent-badge";

export type TrustMode = "off" | "optional" | "require";

export function parseTrustMode(raw: string): TrustMode {
  const v = raw.trim().toLowerCase();
  if (v === "" || v === "off") return "off";
  if (v === "optional" || v === "require") return v;
  // A typo must stop the process at boot, not silently disable a gate (same rule as TYPE_MAX_USD).
  throw new Error(`env TRUST_MODE: "${raw}" is not off | optional | require`);
}
