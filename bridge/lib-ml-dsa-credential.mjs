// Copied unchanged from Arithmos Markets (artifacts/arithmos-portal/src/lib/ml-dsa-credential.mjs) so testnet keys
// and backups use the same ML-DSA-87 format, password encryption and signing context as the mainnet Ledger.
import {
  CryptoBytes,
  CryptoPublicKeyBytes,
  CryptoSecretKeyBytes,
  cryptoSignKeypair,
  cryptoSignSignature,
  cryptoSignVerify,
  validatePublicKey,
} from "@theqrl/mldsa87";
import { scryptAsync } from "@noble/hashes/scrypt.js";
import { keccak_256 } from "@noble/hashes/sha3.js";

export const ML_DSA_ALGORITHM = "ML-DSA-87";
export const ML_DSA_CONTEXT = "ARITHMOS_ACTION_V1";
export const ML_DSA_PUBLIC_KEY_BYTES = CryptoPublicKeyBytes;
export const ML_DSA_SECRET_KEY_BYTES = CryptoSecretKeyBytes;
export const ML_DSA_SIGNATURE_BYTES = CryptoBytes;
export const PASSWORD_MIN_LENGTH = 8;

// v1 encrypts the expanded 4,896-byte secret key. v2 encrypts the 32-byte
// FIPS 204 seed (xi) and regenerates the key pair on unlock; new keys use v2.
const CREDENTIAL_VERSION_EXPANDED = 1;
const CREDENTIAL_VERSION_SEED = 2;
const SEED_BYTES = 32;
const SCRYPT_N = 2 ** 15;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const SCRYPT_DK_LEN = 32;
const CREDENTIAL_AAD = new TextEncoder().encode("Arithmos ML-DSA-87 credential v1");
const SEED_CREDENTIAL_AAD = new TextEncoder().encode("Arithmos ML-DSA-87 seed credential v2");
export const BACKUP_FILE_HEADER = "ARITHM-LEDGER-1";
export const BACKUP_TEXT_PREFIX = "arithm1:";
export const BACKUP_FILE_EXTENSION = ".arithm";
const BACKUP_FORMAT = "arithmos-ledger-backup";
const ACTION_CONTEXT = new TextEncoder().encode(ML_DSA_CONTEXT);
const encoder = new TextEncoder();

function randomBytes(length) {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

function concatBytes(...parts) {
  const output = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function bytesToBase64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  if (typeof value !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error("The encrypted credential is invalid.");
  }
  const binary = atob(value);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

function bytesToHex(bytes) {
  return `0x${Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("")}`;
}

function hexToBytes(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error("The action hash must be 32-byte hex.");
  }
  const result = new Uint8Array(32);
  for (let index = 0; index < result.length; index += 1) {
    result[index] = Number.parseInt(value.slice(2 + index * 2, 4 + index * 2), 16);
  }
  return result;
}

function hashHex(bytes) {
  return bytesToHex(keccak_256(bytes));
}

function credentialAdditionalData(publicKeyHash, version = CREDENTIAL_VERSION_EXPANDED) {
  return concatBytes(
    version === CREDENTIAL_VERSION_SEED ? SEED_CREDENTIAL_AAD : CREDENTIAL_AAD,
    hexToBytes(publicKeyHash),
  );
}

function validatePassword(password) {
  if (typeof password !== "string" || Array.from(password).length < PASSWORD_MIN_LENGTH) {
    throw new Error("Password must contain at least 8 characters.");
  }
}

function validateCredentialShape(credential) {
  if (
    !credential
      || (credential.version !== CREDENTIAL_VERSION_EXPANDED && credential.version !== CREDENTIAL_VERSION_SEED)
      || credential.algorithm !== ML_DSA_ALGORITHM
      || credential.kdf?.name !== "scrypt"
      || credential.kdf.N !== SCRYPT_N
      || credential.kdf.r !== SCRYPT_R
      || credential.kdf.p !== SCRYPT_P
      || credential.encryption?.name !== "AES-GCM"
  ) throw new Error("The encrypted credential format is unsupported.");

  const salt = base64ToBytes(credential.kdf.salt);
  const iv = base64ToBytes(credential.encryption.iv);
  const publicKey = base64ToBytes(credential.publicKey);
  const ciphertext = base64ToBytes(credential.ciphertext);
  if (salt.length !== 16 || iv.length !== 12 || publicKey.length !== CryptoPublicKeyBytes) {
    throw new Error("The encrypted credential is invalid.");
  }
  const plaintextLength = credential.version === CREDENTIAL_VERSION_SEED ? SEED_BYTES : CryptoSecretKeyBytes;
  if (typeof credential.publicKeyHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(credential.publicKeyHash)) {
    throw new Error("The encrypted credential is invalid.");
  }
  if (ciphertext.length !== plaintextLength + 16) {
    throw new Error("The encrypted credential is invalid.");
  }
  const publicKeyCheck = validatePublicKey(publicKey);
  if (!publicKeyCheck.ok || hashHex(publicKey).toLowerCase() !== credential.publicKeyHash.toLowerCase()) {
    throw new Error("The encrypted credential public key is invalid.");
  }
  return { salt, iv, publicKey, ciphertext };
}

async function deriveEncryptionKey(password, salt) {
  const passwordBytes = encoder.encode(password);
  try {
    return await scryptAsync(passwordBytes, salt, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      dkLen: SCRYPT_DK_LEN,
      maxmem: SCRYPT_MAXMEM,
    });
  } finally {
    passwordBytes.fill(0);
  }
}

async function importAesKey(rawKey, usage) {
  return globalThis.crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, [usage]);
}

/// Creates a local self-custody credential. The password never leaves this
/// module: it derives an AES-GCM key that encrypts the 32-byte ML-DSA seed.
export async function createEncryptedCredential(password) {
  validatePassword(password);
  const seed = randomBytes(SEED_BYTES);
  const publicKey = new Uint8Array(CryptoPublicKeyBytes);
  const secretKey = new Uint8Array(CryptoSecretKeyBytes);
  cryptoSignKeypair(seed, publicKey, secretKey);
  secretKey.fill(0);
  const publicKeyHash = hashHex(publicKey);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  let derivedKey;
  try {
    derivedKey = await deriveEncryptionKey(password, salt);
    const aesKey = await importAesKey(derivedKey, "encrypt");
    const ciphertext = new Uint8Array(await globalThis.crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: credentialAdditionalData(publicKeyHash, CREDENTIAL_VERSION_SEED),
        tagLength: 128,
      },
      aesKey,
      seed,
    ));
    return {
      version: CREDENTIAL_VERSION_SEED,
      algorithm: ML_DSA_ALGORITHM,
      kdf: { name: "scrypt", N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, salt: bytesToBase64(salt) },
      encryption: { name: "AES-GCM", iv: bytesToBase64(iv) },
      publicKey: bytesToBase64(publicKey),
      publicKeyHash,
      ciphertext: bytesToBase64(ciphertext),
    };
  } finally {
    seed.fill(0);
    derivedKey?.fill(0);
  }
}

/// Opens the encrypted key only in local memory after the user enters the password.
export async function unlockCredential(password, credential) {
  validatePassword(password);
  const { salt, iv, publicKey, ciphertext } = validateCredentialShape(credential);
  let derivedKey;
  let plaintext;
  try {
    derivedKey = await deriveEncryptionKey(password, salt);
    const aesKey = await importAesKey(derivedKey, "decrypt");
    plaintext = new Uint8Array(await globalThis.crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: credentialAdditionalData(credential.publicKeyHash, credential.version),
        tagLength: 128,
      },
      aesKey,
      ciphertext,
    ));
    if (credential.version === CREDENTIAL_VERSION_SEED) {
      if (plaintext.length !== SEED_BYTES) throw new Error("bad seed");
      const regeneratedPublicKey = new Uint8Array(CryptoPublicKeyBytes);
      const secretKey = new Uint8Array(CryptoSecretKeyBytes);
      cryptoSignKeypair(plaintext, regeneratedPublicKey, secretKey);
      if (hashHex(regeneratedPublicKey).toLowerCase() !== credential.publicKeyHash.toLowerCase()) {
        secretKey.fill(0);
        throw new Error("seed mismatch");
      }
      return { publicKey, publicKeyHash: credential.publicKeyHash, secretKey };
    }
    if (plaintext.length !== CryptoSecretKeyBytes) throw new Error("bad key");
    const secretKey = plaintext;
    plaintext = undefined;
    return { publicKey, publicKeyHash: credential.publicKeyHash, secretKey };
  } catch {
    throw new Error("Incorrect password or damaged credential.");
  } finally {
    plaintext?.fill(0);
    derivedKey?.fill(0);
  }
}

/// Confirms the password opens this credential, then wipes the key from memory.
export async function verifyCredentialPassword(password, credential) {
  const unlocked = await unlockCredential(password, credential);
  unlocked.secretKey.fill(0);
  return unlocked.publicKeyHash;
}

/// Signs the exact 32-byte action hash with a password-unlocked ML-DSA key.
export async function signActionHash(password, credential, actionHash) {
  const unlocked = await unlockCredential(password, credential);
  try {
    const signature = new Uint8Array(CryptoBytes);
    const result = cryptoSignSignature(signature, hexToBytes(actionHash), unlocked.secretKey, true, ACTION_CONTEXT);
    if (result !== 0) throw new Error("ML-DSA signing failed.");
    return bytesToHex(signature);
  } finally {
    unlocked.secretKey.fill(0);
  }
}

export function verifyActionHashSignature(publicKeyValue, signatureValue, actionHash) {
  try {
    const publicKey = typeof publicKeyValue === "string" ? base64ToBytes(publicKeyValue) : publicKeyValue;
    const signature = typeof signatureValue === "string"
      ? signatureValue.startsWith("0x")
        ? Uint8Array.from(signatureValue.slice(2).match(/.{2}/g) ?? [], byte => Number.parseInt(byte, 16))
        : base64ToBytes(signatureValue)
      : signatureValue;
    if (publicKey.length !== CryptoPublicKeyBytes || signature.length !== CryptoBytes) return false;
    const keyCheck = validatePublicKey(publicKey);
    if (!keyCheck.ok) return false;
    return cryptoSignVerify(signature, hexToBytes(actionHash), publicKey, ACTION_CONTEXT);
  } catch {
    return false;
  }
}

/// Matches keccak256(abi.encode(keccak256(publicKey), keccak256(signature))).
export function actionProofHash(publicKeyBytes, signatureBytes) {
  const publicKeyHash = keccak_256(publicKeyBytes);
  const signatureHash = keccak_256(signatureBytes);
  return bytesToHex(keccak_256(concatBytes(publicKeyHash, signatureHash)));
}

export function decodePublicKey(credential) {
  const { publicKey } = validateCredentialShape(credential);
  return publicKey;
}

function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(value) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("This backup is not a valid Arithmos Ledger backup.");
  const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  return base64ToBytes(padded);
}

function shortAccount(account) {
  return `${account.slice(0, 6)}${account.slice(-4)}`.toLowerCase();
}

/// Builds the backup of an encrypted credential. The backup holds exactly
/// what this browser stores: the key stays encrypted with the user's password.
export function encodeCredentialBackup(credential, account, createdAt = new Date()) {
  validateCredentialShape(credential);
  if (typeof account !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(account)) {
    throw new Error("A valid wallet address is required for the backup.");
  }
  const payload = {
    format: BACKUP_FORMAT,
    version: 1,
    account: account.toLowerCase(),
    createdAt: createdAt.toISOString(),
    credential,
  };
  const body = bytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  return {
    fileName: `arithmos-ledger-${shortAccount(account)}${BACKUP_FILE_EXTENSION}`,
    fileText: `${BACKUP_FILE_HEADER}\n${body}\n`,
    text: `${BACKUP_TEXT_PREFIX}${body}`,
  };
}

/// Reads a backup file's contents or pasted backup text, whatever the file was named.
export function decodeCredentialBackup(input) {
  if (typeof input !== "string") throw new Error("This backup is not a valid Arithmos Ledger backup.");
  let body = input.trim();
  if (body.startsWith(BACKUP_FILE_HEADER)) body = body.slice(BACKUP_FILE_HEADER.length);
  else if (body.startsWith(BACKUP_TEXT_PREFIX)) body = body.slice(BACKUP_TEXT_PREFIX.length);
  else throw new Error("This is not an Arithmos Ledger backup. Choose your .arithm file or paste text that starts with arithm1:.");
  body = body.replace(/\s+/g, "");
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(body)));
  } catch {
    throw new Error("This backup is incomplete or damaged. Copy the whole text, or choose the original file.");
  }
  if (!payload || payload.format !== BACKUP_FORMAT || payload.version !== 1
      || typeof payload.account !== "string" || !/^0x[0-9a-f]{40}$/.test(payload.account)) {
    throw new Error("This backup is not a valid Arithmos Ledger backup.");
  }
  try {
    validateCredentialShape(payload.credential);
  } catch {
    throw new Error("This backup is incomplete or damaged. Copy the whole text, or choose the original file.");
  }
  return { account: payload.account, createdAt: payload.createdAt, credential: payload.credential };
}
