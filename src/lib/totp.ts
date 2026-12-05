import { createHmac, randomBytes, timingSafeEqual } from "crypto";

/**
 * Minimal, dependency-free TOTP (RFC 6238) implementation used for optional
 * two-factor authentication. SHA-1, 6 digits, 30 second period — the defaults
 * understood by Google Authenticator, Authy, 1Password, etc.
 */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export const TOTP_DIGITS = 6;
export const TOTP_PERIOD_SECONDS = 30;
// Allow one period of clock drift in either direction.
const DEFAULT_WINDOW = 1;

function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";

  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }

  return output;
}

function base32Decode(input: string): Buffer {
  const clean = input.replace(/=+$/g, "").replace(/\s+/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) throw new Error("Invalid base32 secret");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

/** Generates a new 160-bit base32 secret (the RFC 4226 recommendation). */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

function hotp(secret: string, counter: number): string {
  const key = base32Decode(secret);
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));

  const digest = createHmac("sha1", key).update(counterBuffer).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);

  return (binary % 10 ** TOTP_DIGITS).toString().padStart(TOTP_DIGITS, "0");
}

export function generateTotp(secret: string, timestamp = Date.now()): string {
  const counter = Math.floor(timestamp / 1000 / TOTP_PERIOD_SECONDS);
  return hotp(secret, counter);
}

/**
 * Verifies a TOTP code in constant time, tolerating a small clock skew.
 * Returns false rather than throwing so callers can treat malformed input as a
 * normal failed attempt.
 */
export function verifyTotp(
  secret: string,
  token: string,
  window = DEFAULT_WINDOW,
  timestamp = Date.now()
): boolean {
  const candidate = token.replace(/\s+/g, "");
  if (!new RegExp(`^\\d{${TOTP_DIGITS}}$`).test(candidate)) return false;

  let secretKey: Buffer;
  try {
    secretKey = base32Decode(secret);
  } catch {
    return false;
  }
  if (secretKey.length === 0) return false;

  const counter = Math.floor(timestamp / 1000 / TOTP_PERIOD_SECONDS);
  const expected = Buffer.from(candidate);
  let valid = false;

  for (let offset = -window; offset <= window; offset++) {
    const generated = Buffer.from(hotp(secret, counter + offset));
    if (
      generated.length === expected.length &&
      timingSafeEqual(generated, expected)
    ) {
      valid = true;
    }
  }

  return valid;
}

/** Builds the otpauth:// URI consumed by authenticator apps. */
export function buildTotpUri(params: {
  secret: string;
  accountName: string;
  issuer: string;
}): string {
  const issuer = encodeURIComponent(params.issuer);
  const account = encodeURIComponent(params.accountName);
  const secret = encodeURIComponent(params.secret);
  return `otpauth://totp/${issuer}:${account}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_PERIOD_SECONDS}`;
}
