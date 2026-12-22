// ML-DSA-65 keys for the BNB Smart Chain testnet Ledger, where every action is verified on-chain by the
// BEP-736 precompile at 0x71. A Ledger's ML-DSA-65 key is derived from its ML-DSA-87 key, so the same
// password-encrypted credential and backup open both: nothing new to back up.
//
// The precompile accepts exactly: public key (1952 bytes) | 32-byte message | signature (3309 bytes), signed
// with the FIPS 204 empty context. Domain separation comes from the action hash itself, which commits to the
// chain ID and the bridge contract (see PqLedgerBridge.actionHash).
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { keccak_256, shake256 } from "@noble/hashes/sha3.js";
import { unlockCredential } from "./lib-ml-dsa-credential.mjs";

export * from "./lib-ml-dsa-credential.mjs";

export const ML_DSA_65_ALGORITHM = "ML-DSA-65";
export const ML_DSA_65_PUBLIC_KEY_BYTES = 1952;
export const ML_DSA_65_SIGNATURE_BYTES = 3309;
export const BSC_VERIFIER = "0x0000000000000000000000000000000000000071";

const DOMAIN = new TextEncoder().encode("Arithmos ML-DSA-65 key from ML-DSA-87 v1");
const toHex = (bytes) => `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
const fromHex = (hex) => {
  const clean = String(hex).replace(/^0x/, "");
  if (!/^([0-9a-fA-F]{2})*$/.test(clean)) throw new Error("Expected hex.");
  return Uint8Array.from(clean.match(/.{2}/g) ?? [], (byte) => Number.parseInt(byte, 16));
};

/** The ML-DSA-65 key pair that belongs to an ML-DSA-87 secret key (deterministic). The caller wipes secretKey. */
export function mlDsa65FromMlDsa87(secretKey87) {
  const input = new Uint8Array(DOMAIN.length + secretKey87.length);
  input.set(DOMAIN);
  input.set(secretKey87, DOMAIN.length);
  const seed = shake256(input, { dkLen: 32 });
  try {
    return ml_dsa65.keygen(seed);
  } finally {
    seed.fill(0);
    input.fill(0);
  }
}

/** The Ledger address of an ML-DSA-65 public key: the last 20 bytes of its keccak256 hash (EIP-55 checksummed). */
export function account65Of(publicKeyHex) {
  const lower = toHex(keccak_256(fromHex(publicKeyHex))).slice(-40);
  const hash = toHex(keccak_256(new TextEncoder().encode(lower))).slice(2);
  return `0x${[...lower].map((ch, i) => (Number.parseInt(hash[i], 16) >= 8 ? ch.toUpperCase() : ch)).join("")}`;
}

/** Opens the credential and returns the ML-DSA-65 public key (hex) of this Ledger. */
export async function mlDsa65PublicKey(password, credential) {
  const unlocked = await unlockCredential(password, credential);
  try {
    const key = mlDsa65FromMlDsa87(unlocked.secretKey);
    key.secretKey.fill(0);
    return toHex(key.publicKey);
  } finally {
    unlocked.secretKey.fill(0);
  }
}

/** Signs a 32-byte action hash with the Ledger's ML-DSA-65 key (empty context, as the precompile expects). */
export async function signActionHash65(password, credential, actionHash) {
  const unlocked = await unlockCredential(password, credential);
  const key = mlDsa65FromMlDsa87(unlocked.secretKey);
  try {
    const message = fromHex(actionHash);
    if (message.length !== 32) throw new Error("The action hash must be 32 bytes.");
    return { publicKey: toHex(key.publicKey), signature: toHex(ml_dsa65.sign(message, key.secretKey)) };
  } finally {
    key.secretKey.fill(0);
    unlocked.secretKey.fill(0);
  }
}

/** The same check the precompile makes, run off-chain so a bad request is refused before it costs gas. */
export function verifyActionHash65(publicKeyHex, signatureHex, actionHash) {
  try {
    const publicKey = fromHex(publicKeyHex);
    const signature = fromHex(signatureHex);
    const message = fromHex(actionHash);
    if (publicKey.length !== ML_DSA_65_PUBLIC_KEY_BYTES || signature.length !== ML_DSA_65_SIGNATURE_BYTES || message.length !== 32) return false;
    return ml_dsa65.verify(signature, message, publicKey);
  } catch {
    return false;
  }
}

/** Precompile input for a signed action, for tests and tools. */
export const precompileInput = (publicKeyHex, actionHash, signatureHex) => `0x${[publicKeyHex, actionHash, signatureHex].map((h) => String(h).replace(/^0x/, "")).join("")}`;
