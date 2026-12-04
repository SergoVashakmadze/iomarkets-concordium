// Concordium badge trust. Pins the property that matters: every path that is not a clean
// "valid, Active, no issues" verdict is a REFUSAL, and an outage never reads as trust.
import { describe, expect, it, vi } from "vitest";
import { TrustGate, isWellFormedBadge, parseTrustMode } from "../src/trust.js";
import { buildDemoApp } from "../src/app.js";
import { generateKeypair } from "../src/receipt.js";

const GOOD = "JyP9YQ12p23Tk9iFqSYa8";
const okBody = { badge_valid: true, issues: [], token_id: 1007, on_chain: { owner_account: "4FCA4r", status: "Active" } };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

describe("badge format", () => {
  it("accepts a short Base58 badge and rejects anything that could escape a URL path", () => {
    expect(isWellFormedBadge(GOOD)).toBe(true);
    for (const bad of ["", "short", "../../etc/passwd", `${GOOD}?x=1`, `${GOOD}/..`, "0OIl" + "a".repeat(20), "a".repeat(50), 42, undefined, null]) {
      expect(isWellFormedBadge(bad), String(bad)).toBe(false);
    }
  });
  it("never calls the registry for a malformed badge", async () => {
    const f = vi.fn();
    const v = await new TrustGate({ fetchImpl: f as unknown as typeof fetch }).verify("../x");
    expect(v).toMatchObject({ ok: false, reason: "malformed_badge" });
    expect(f).not.toHaveBeenCalled();
  });
});

describe("TrustGate.verify", () => {
  it("passes a valid, Active badge and reports the owner", async () => {
    const f = vi.fn(async () => json(okBody));
    const v = await new TrustGate({ fetchImpl: f as unknown as typeof fetch, network: "testnet" }).verify(GOOD);
    expect(v).toMatchObject({ ok: true, reason: "ok", owner: "4FCA4r", tokenId: 1007, network: "testnet" });
    expect(String((f.mock.calls[0] as unknown[])[0])).toBe(`https://agent-registry-mcp.concordium.com/v1/check-badge/${GOOD}?network=testnet`);
  });
  it("refuses when badge_valid is false and surfaces the issues", async () => {
    const v = await new TrustGate({ fetchImpl: (async () => json({ ...okBody, badge_valid: false, issues: ["hash mismatch"] })) as typeof fetch }).verify(GOOD);
    expect(v).toMatchObject({ ok: false, reason: "badge_invalid", issues: ["hash mismatch"] });
  });
  it("refuses a badge whose agent is not Active even if the flag says valid", async () => {
    const v = await new TrustGate({ fetchImpl: (async () => json({ ...okBody, on_chain: { owner_account: "x", status: "Deactivated" } })) as typeof fetch }).verify(GOOD);
    expect(v.ok).toBe(false);
  });
  it("treats a registry 400 as a verdict on the badge", async () => {
    const v = await new TrustGate({ fetchImpl: (async () => json({ error: "bad_request", message: "not a CIS-8004 badge" }, 400)) as typeof fetch }).verify(GOOD);
    expect(v).toMatchObject({ ok: false, reason: "badge_invalid", issues: ["not a CIS-8004 badge"] });
  });
  it("fails closed on 5xx, network error, timeout and garbage, and does not cache them", async () => {
    let n = 0;
    const gate = new TrustGate({ fetchImpl: (async () => { n++; return json({}, 503); }) as typeof fetch });
    expect((await gate.verify(GOOD)).reason).toBe("bad_response");
    expect((await gate.verify(GOOD)).reason).toBe("bad_response");
    expect(n).toBe(2);
    expect((await new TrustGate({ fetchImpl: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch }).verify(GOOD)).reason).toBe("unreachable");
    expect((await new TrustGate({ fetchImpl: (async () => new Response("<html>", { status: 200 })) as typeof fetch }).verify(GOOD)).reason).toBe("bad_response");
    expect((await new TrustGate({ fetchImpl: (async () => json({ issues: [] })) as typeof fetch }).verify(GOOD)).ok).toBe(false);
  });
  it("caches a real verdict for the TTL, then asks again", async () => {
    let t = 0, n = 0;
    const gate = new TrustGate({ cacheTtlMs: 1000, now: () => t, fetchImpl: (async () => { n++; return json(okBody); }) as typeof fetch });
    await gate.verify(GOOD); await gate.verify(GOOD);
    expect(n).toBe(1);
    t = 1500; await gate.verify(GOOD);
    expect(n).toBe(2);
  });
});

describe("TRUST_MODE", () => {
  it("parses and throws on a typo rather than silently disabling the gate", () => {
    expect(parseTrustMode("")).toBe("off");
    expect(parseTrustMode(" Require ")).toBe("require");
    expect(() => parseTrustMode("requre")).toThrow(/TRUST_MODE/);
  });
});

const appWith = (trust: TrustGate, mode: "off" | "optional" | "require", requireAboveUsd = 0) =>
  buildDemoApp({ base: "http://x", receiptPrivateKey: generateKeypair().privateKey, trust, trustPolicy: { mode, requireAboveUsd }, log: () => {} });

describe("POST /v1/quote gate", () => {
  const quote = (app: ReturnType<typeof appWith>, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
    app.request("/v1/quote", {
      method: "POST", headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ type: "esim", offerId: "mock-esim-in-5gb-30d", ...extra }),
    });
  const okGate = () => new TrustGate({ fetchImpl: (async () => json(okBody)) as typeof fetch });
  const badGate = () => new TrustGate({ fetchImpl: (async () => json({ ...okBody, badge_valid: false, issues: ["inactive"] })) as typeof fetch });
  const downGate = () => new TrustGate({ fetchImpl: (async () => { throw new TypeError("down"); }) as typeof fetch });

  it("off: ignores badges entirely", async () => {
    const r = await quote(appWith(badGate(), "off"), {}, { "x-agent-badge": GOOD });
    expect(r.status).toBe(200);
    expect((await r.json() as Record<string, unknown>).buyer_trust).toBeUndefined();
  });
  it("optional: reports the verdict but never blocks", async () => {
    const r = await quote(appWith(badGate(), "optional"), {}, { "x-agent-badge": GOOD });
    expect(r.status).toBe(200);
    expect((await r.json() as { buyer_trust: { ok: boolean } }).buyer_trust.ok).toBe(false);
  });
  it("require: refuses with no badge (403), a bad badge (403), and an outage (503); accepts a good one", async () => {
    const none = await quote(appWith(okGate(), "require"));
    expect(none.status).toBe(403);
    expect((await none.json() as { reason: string }).reason).toBe("missing_badge");
    expect((await quote(appWith(badGate(), "require"), {}, { "x-agent-badge": GOOD })).status).toBe(403);
    expect((await quote(appWith(downGate(), "require"), {}, { "x-agent-badge": GOOD })).status).toBe(503);
    const good = await quote(appWith(okGate(), "require"), { agentBadge: GOOD });
    expect(good.status).toBe(200);
    expect((await good.json() as { buyer_trust: { ok: boolean; owner: string } }).buyer_trust).toMatchObject({ ok: true, owner: "4FCA4r" });
  });
  it("require above a threshold leaves small purchases frictionless", async () => {
    expect((await quote(appWith(badGate(), "require", 1000))).status).toBe(200);
  });
  it("GET /v1/trust describes the policy and how to present a badge", async () => {
    const j = await (await appWith(okGate(), "require", 5).request("/v1/trust")).json() as { mode: string; requireAboveUsd: number; buyer: { howToPresent: string } };
    expect(j).toMatchObject({ mode: "require", requireAboveUsd: 5 });
    expect(j.buyer.howToPresent).toContain("x-agent-badge");
  });
});
