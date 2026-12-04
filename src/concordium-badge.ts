// Pure helpers for the "Verified by Concordium" badge. No network, no SDK.
//
// Per Concordium's badge spec the short form is Base58Check of
//   0x02 ‖ ULEB128(contract_index) ‖ ULEB128(contract_subindex) ‖ token_id_bytes
// where token_id is the 8-byte little-endian TokenIdU64 minted by the CIS-8004 registry.
// Checked against a real registered testnet agent: token 1007 on <12802,0> is
// JyP9YQ12p23Tk9iFqSYa8 (see test/concordium-badge.test.ts).
import { createHash } from "node:crypto";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function uleb128(n: bigint | number): Buffer {
  let v = BigInt(n);
  const out: number[] = [];
  for (;;) {
    const b = Number(v & 0x7fn);
    v >>= 7n;
    if (v !== 0n) out.push(b | 0x80);
    else { out.push(b); break; }
  }
  return Buffer.from(out);
}

function base58(buf: Buffer): string {
  let n = 0n;
  for (const x of buf) n = (n << 8n) | BigInt(x);
  let out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const x of buf) { if (x === 0) out = "1" + out; else break; }
  return out;
}

function sha256(b: Buffer): Buffer { return createHash("sha256").update(b).digest(); }

/** Base58Check: payload + first 4 bytes of double-SHA-256. */
export function base58check(payload: Buffer): string {
  return base58(Buffer.concat([payload, sha256(sha256(payload)).subarray(0, 4)]));
}

export function tokenIdBytes(tokenId: bigint | number | string): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(tokenId));
  return b;
}

/** The badge for token `tokenId` in registry `<index,subindex>`. */
export function badgeFor(registry: { index: number | bigint; subindex?: number | bigint }, tokenId: bigint | number | string): string {
  return base58check(Buffer.concat([Buffer.from([2]), uleb128(registry.index), uleb128(registry.subindex ?? 0), tokenIdBytes(tokenId)]));
}

/** SHA-256 of the card EXACTLY as served — never a re-serialisation. This is what is pinned on-chain. */
export function cardHashHex(servedBytes: Buffer | Uint8Array): string {
  return sha256(Buffer.from(servedBytes)).toString("hex");
}
