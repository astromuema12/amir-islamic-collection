import { cookies } from "next/headers";
import { db } from "@/lib/db";
import { users, sessions } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { compare, hash } from "bcryptjs";
import { v4 as uuidv4 } from "uuid";
import { randomBytes } from "crypto";
import { isAdminEmail } from "@/lib/constants";

/**
 * Session tokens are bearer credentials, so they are generated from a CSPRNG
 * (256 bits) rather than a UUID, which only has 122 bits of randomness.
 */
export function generateSessionToken(): string {
  return randomBytes(32).toString("hex");
}

export async function createSession(userId: string) {
  const token = generateSessionToken();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  await db.insert(sessions).values({
    id: uuidv4(),
    userId,
    token,
    expiresAt,
  });

  const cookieStore = await cookies();
  cookieStore.set("session_token", token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    expires: expiresAt,
    path: "/",
  });

  return token;
}

export async function getSession() {
  const cookieStore = await cookies();
  const token = cookieStore.get("session_token")?.value;
  if (!token) return null;

  const [session] = await db
    .select()
    .from(sessions)
    .where(eq(sessions.token, token));

  if (!session || session.expiresAt < new Date()) {
    if (session) {
      await db.delete(sessions).where(eq(sessions.id, session.id));
    }
    return null;
  }

  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.id, session.userId));

  if (!user) return null;

  return { user, session };
}

export async function getCurrentUser() {
  const session = await getSession();
  if (!session?.user) return null;
  const u = session.user;
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    emailVerified: u.emailVerified,
    image: u.image ?? undefined,
    role: u.role as "user" | "seller" | "admin" | "super_admin",
    phone: u.phone ?? undefined,
    bio: u.bio ?? undefined,
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
  };
}

export async function hashPassword(password: string) {
  return hash(password, 12);
}

export async function verifyPassword(password: string, hashedPassword: string) {
  return compare(password, hashedPassword);
}

export async function logout() {
  const cookieStore = await cookies();
  const token = cookieStore.get("session_token")?.value;
  if (token) {
    await db.delete(sessions).where(eq(sessions.token, token));
  }
  cookieStore.delete("session_token");
}

export async function requireAuth() {
  const user = await getCurrentUser();
  if (!user) throw new Error("Unauthorized");
  return user;
}

export async function requireRole(...roles: string[]) {
  const user = await requireAuth();
  if (!roles.includes(user.role)) throw new Error("Forbidden");
  return user;
}

export function isAdminUser(
  user: { role: string; email?: string | null } | null | undefined,
): boolean {
  if (!user) return false;
  if (user.role !== "admin" && user.role !== "super_admin") return false;
  return isAdminEmail(user.email);
}

/**
 * Landing route after a successful sign-in. Derived only from the stored user
 * record, never from a client-supplied parameter, so a normal user cannot
 * reach the admin area by tampering with a redirect value.
 */
export function getPostLoginPath(
  user: { role: string; email?: string | null } | null | undefined,
): string {
  return isAdminUser(user) ? "/admin" : "/";
}
