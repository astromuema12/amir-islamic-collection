import { cookies } from "next/headers";
import { createHmac, timingSafeEqual } from "crypto";

/**
 * Short-lived, signed challenge used between the password/OAuth step and the
 * TOTP verification step. Keeping it in an httpOnly cookie means the second
 * step cannot be pointed at a different account by the client.
 */

const TWO_FACTOR_COOKIE = "mfa_challenge";
const TWO_FACTOR_CHALLENGE_TTL_MS = 5 * 60 * 1000;

type ChallengeCookieOptions = {
  httpOnly: boolean;
  secure: boolean;
  sameSite: "lax";
  maxAge: number;
  path: string;
};

type ChallengeCookie = {
  name: string;
  value: string;
  options: ChallengeCookieOptions;
};

function getAuthSecret(): string {
  const secret = process.env.AUTH_SECRET;
  if (!secret) throw new Error("AUTH_SECRET is not set");
  return secret;
}

function signChallenge(payload: string): string {
  return createHmac("sha256", getAuthSecret()).update(payload).digest("hex");
}

/**
 * Builds the challenge cookie without touching the request store. Route
 * handlers use this to attach the cookie to a redirect response directly;
 * server actions can use `issueTwoFactorChallenge`.
 */
export function buildTwoFactorChallengeCookie(userId: string): ChallengeCookie {
  const expires = Date.now() + TWO_FACTOR_CHALLENGE_TTL_MS;
  const payload = `${userId}.${expires}`;

  return {
    name: TWO_FACTOR_COOKIE,
    value: `${payload}.${signChallenge(payload)}`,
    options: {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: Math.floor(TWO_FACTOR_CHALLENGE_TTL_MS / 1000),
      path: "/",
    },
  };
}

export async function issueTwoFactorChallenge(userId: string) {
  const cookie = buildTwoFactorChallengeCookie(userId);
  const cookieStore = await cookies();
  cookieStore.set(cookie.name, cookie.value, cookie.options);
}

export async function readTwoFactorChallenge(): Promise<string | null> {
  const cookieStore = await cookies();
  const raw = cookieStore.get(TWO_FACTOR_COOKIE)?.value;
  if (!raw) return null;

  const parts = raw.split(".");
  if (parts.length !== 3) return null;

  const [userId, expires, signature] = parts;
  const expiresAt = Number(expires);
  if (!userId || !Number.isFinite(expiresAt) || expiresAt < Date.now()) {
    return null;
  }

  const expected = signChallenge(`${userId}.${expires}`);
  const providedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (
    providedBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(providedBuffer, expectedBuffer)
  ) {
    return null;
  }

  return userId;
}

export async function clearTwoFactorChallenge() {
  const cookieStore = await cookies();
  cookieStore.delete(TWO_FACTOR_COOKIE);
}
