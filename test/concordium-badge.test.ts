import { describe, expect, it } from "vitest";
import { badgeFor, cardHashHex, uleb128 } from "../src/concordium-badge.js";
import { isWellFormedBadge } from "../src/trust.js";

describe("badge encoding", () => {
  it("reproduces two badges that Concordium's own registry service verified as valid", () => {
    // Real registered testnet agent (check-badge → badge_valid:true, token_id 1007).
    expect(badgeFor({ index: 12802 }, 1007)).toBe("JyP9YQ12p23Tk9iFqSYa8");
    // Real registered MAINNET-registry agent (token 484 on <10082,0>).
    expect(badgeFor({ index: 10082 }, 484)).toBe("Mf22soLh1NuZYFgBK8iSs");
  });
  it("produces badges the verifier's format check accepts", () => {
    expect(isWellFormedBadge(badgeFor({ index: 12802 }, 1))).toBe(true);
  });
  it("encodes ULEB128", () => {
    expect([...uleb128(0)]).toEqual([0]);
    expect([...uleb128(127)]).toEqual([127]);
    expect([...uleb128(128)]).toEqual([0x80, 1]);
    expect([...uleb128(12802)]).toEqual([0x82, 0x64]);
  });
  it("hashes served bytes, so a re-serialised card would not match", () => {
    const a = Buffer.from('{"a":1,"b":2}');
    const b = Buffer.from('{ "a": 1, "b": 2 }');
    expect(cardHashHex(a)).not.toBe(cardHashHex(b));
    expect(cardHashHex(a)).toHaveLength(64);
  });
});
