// Generate a receipt-signing key into a file (mode 600) and print its public half.
//   pnpm gen-key ./receipt.key
import { writeFileSync, existsSync } from "node:fs";
import { generateKeypair } from "../src/receipt.js";
const file = process.argv[2] ?? "receipt.key";
if (existsSync(file)) { console.error(`${file} exists; not overwriting`); process.exit(1); }
const { privateKey, publicKey } = generateKeypair();
writeFileSync(file, privateKey + "\n", { mode: 0o600 });
console.log(`wrote ${file}\npublic key ${publicKey}\nstart the server with RECEIPT_KEY_FILE=${file}`);
