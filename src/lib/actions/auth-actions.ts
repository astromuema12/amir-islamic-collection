"use server";

import { db } from "@/lib/db";
import { withRLS } from "@/lib/db/rls";
import {
  users,
  sessions,
  verificationTokens,
  notifications,
  wishlists,
  reviews,
  sellerProfiles,
  cart,
  addresses,
  orders,
} from "@/lib/db/schema";
import { eq, and, notInArray } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { hashPassword, verifyPassword, createSession, logout as clearSession, getCurrentUser, getPostLoginPath } from "@/lib/auth";
import { loginSchema, registerSchema, profileSchema } from "@/lib/validations";
import { sendEmail } from "@/lib/resend";
import { revalidatePath } from "next/cache";
import { headers, cookies } from "next/headers";
import { rateLimit } from "@/lib/rate-limit";
import { getClientIp } from "@/lib/request-ip";
import {
  buildTotpUri,
  generateTotpSecret,
  verifyTotp,
} from "@/lib/totp";
import {
  clearTwoFactorChallenge,
  issueTwoFactorChallenge,
  readTwoFactorChallenge,
} from "@/lib/mfa-challenge";

export type CurrentUser = {
  id: string;
  name: string;
  email: string;
  image: string | undefined;
  role: "user" | "seller" | "admin" | "super_admin";
  phone: string | undefined;
  bio: string | undefined;
} | null;

export type TwoFactorSetupResult =
  | {
      success: true;
      secret: string;
      uri: string;
      issuer: string;
      account: string;
    }
  | { error: string };

export async function getCurrentUserAction(): Promise<CurrentUser> {
  const user = await getCurrentUser();
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    image: user.image,
    role: user.role,
    phone: user.phone,
    bio: user.bio,
  };
}

async function issueEmailVerification(email: string): Promise<boolean> {
  const token = uuidv4();
  await db.insert(verificationTokens).values({
    id: uuidv4(),
    email,
    token,
    type: "email_verification",
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
  });

  const verifyUrl = `${process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000"}/api/auth/verify-email?token=${token}`;

  // Local development without Resend credentials can still complete the flow.
  if (process.env.NODE_ENV === "development" && !process.env.RESEND_API_KEY) {
    console.log(`[auth] Verification link for ${email}: ${verifyUrl}`);
    return true;
  }

  try {
    await sendEmail({
      to: email,
      subject: "Verify your email address",
      html: `<p>Please verify your email address to finish creating your account.</p><p><a href="${verifyUrl}">Verify my email</a></p><p>This link expires in 24 hours.</p>`,
    });
    return true;
  } catch (error) {
    console.error("[auth] Failed to send verification email:", error);
    return false;
  }
}

export async function register(formData: FormData) {
  try {
    const hdrs = await headers();
    const ip = getClientIp(hdrs);
    const rl = await rateLimit(`register:${ip}`, 3, 3_600_000, { failClosed: true });
    if (!rl.success) return { error: { email: ["Too many registration attempts. Please try again later."] } };

    const raw = {
      name: formData.get("name") as string,
      email: formData.get("email") as string,
      password: formData.get("password") as string,
      confirmPassword: formData.get("confirmPassword") as string,
    };

    const parsed = registerSchema.safeParse(raw);
    if (!parsed.success) {
      return { error: parsed.error.flatten().fieldErrors };
    }

    const existingUser = await db
      .select()
      .from(users)
      .where(eq(users.email, parsed.data.email))
      .limit(1);

    if (existingUser.length > 0) {
      return { error: { email: ["Registration failed. Please try again."] } };
    }

    const hashed = await hashPassword(parsed.data.password);
    const userId = uuidv4();

    await db.insert(users).values({
      id: userId,
      name: parsed.data.name,
      email: parsed.data.email,
      password: hashed,
      emailVerified: false,
    });

    const verificationSent = await issueEmailVerification(parsed.data.email);
    if (!verificationSent) {
      // Do not leave an unverifiable account behind on a retry.
      await db
        .delete(verificationTokens)
        .where(
          and(
            eq(verificationTokens.email, parsed.data.email),
            eq(verificationTokens.type, "email_verification")
          )
        );
      await db.delete(users).where(eq(users.id, userId));
      return {
        error: { email: ["Could not send the verification email. Please try again."] },
      };
    }

    revalidatePath("/");

    return { success: true, requiresVerification: true };
  } catch (error) {
    console.error("[auth] register failed:", error);
    return { error: "Registration failed. Please try again." };
  }
}

export async function login(formData: FormData) {
  try {
    const hdrs = await headers();
    const ip = getClientIp(hdrs);
    const rl = await rateLimit(`login:${ip}`, 5, 60_000, { failClosed: true });
    if (!rl.success) return { error: { email: ["Too many login attempts. Please try again later."] } };

    const raw = {
      email: formData.get("email") as string,
      password: formData.get("password") as string,
    };

    const parsed = loginSchema.safeParse(raw);
    if (!parsed.success) {
      return { error: parsed.error.flatten().fieldErrors };
    }

    // Per-account limit on top of the per-IP limit so distributed password
    // guessing against a single account is throttled even across many IPs.
    const accountKey = parsed.data.email.trim().toLowerCase();
    const accountRl = await rateLimit(
      `login-account:${accountKey}`,
      10,
      15 * 60_000,
      { failClosed: true },
    );
    if (!accountRl.success) {
      return { error: { email: ["Too many login attempts. Please try again later."] } };
    }

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.email, parsed.data.email))
      .limit(1);

    if (!user || !user.password) {
      return { error: { email: ["Invalid email or password"] } };
    }

    const valid = await verifyPassword(parsed.data.password, user.password);
    if (!valid) {
      return { error: { email: ["Invalid email or password"] } };
    }

    if (!user.emailVerified) {
      return {
        error: {
          email: ["Please verify your email address before signing in."],
        },
        code: "UNVERIFIED_EMAIL" as const,
      };
    }

    // Second factor: do not create a session until the TOTP code is verified.
    // Fail closed if the flag is set without a secret (corrupted state must not
    // silently downgrade an account to single-factor login).
    if (user.twoFactorEnabled) {
      if (!user.twoFactorSecret) {
        console.error(
          "[auth] two-factor is enabled without a secret for user",
          user.id
        );
        return {
          error: "Two-factor authentication is misconfigured. Please contact support.",
        };
      }
      await issueTwoFactorChallenge(user.id);
      return { success: false as const, requiresTwoFactor: true as const };
    }

    await createSession(user.id);
    revalidatePath("/");

    return { success: true, redirectTo: getPostLoginPath(user) };
  } catch (error) {
    console.error("[auth] login failed:", error);
    return { error: "Login failed. Please try again." };
  }
}

export async function verifyTwoFactor(formData: FormData) {
  try {
    const hdrs = await headers();
    const ip = getClientIp(hdrs);
    const ipRl = await rateLimit(`2fa-verify:${ip}`, 10, 60_000, {
      failClosed: true,
    });
    if (!ipRl.success) {
      return { error: "Too many verification attempts. Please try again later." };
    }

    const userId = await readTwoFactorChallenge();
    if (!userId) {
      return {
        error: "Your verification session has expired. Please sign in again.",
        code: "MFA_EXPIRED" as const,
      };
    }

    const accountRl = await rateLimit(
      `2fa-verify-account:${userId}`,
      10,
      15 * 60_000,
      { failClosed: true }
    );
    if (!accountRl.success) {
      return { error: "Too many verification attempts. Please try again later." };
    }

    const code = String(formData.get("code") || "").trim();
    if (!/^\d{6}$/.test(code)) {
      return { error: "Enter the 6-digit code from your authenticator app." };
    }

    const [user] = await db
      .select({
        id: users.id,
        role: users.role,
        email: users.email,
        twoFactorEnabled: users.twoFactorEnabled,
        twoFactorSecret: users.twoFactorSecret,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (!user || !user.twoFactorEnabled || !user.twoFactorSecret) {
      await clearTwoFactorChallenge();
      return { error: "Two-factor authentication is not enabled for this account." };
    }

    if (!verifyTotp(user.twoFactorSecret, code)) {
      return { error: "Invalid authentication code. Please try again." };
    }

    await clearTwoFactorChallenge();
    await createSession(user.id);
    revalidatePath("/");

    return { success: true, redirectTo: getPostLoginPath(user) };
  } catch (error) {
    console.error("[auth] verifyTwoFactor failed:", error);
    return { error: "Verification failed. Please try again." };
  }
}

export async function getTwoFactorStatus() {
  try {
    const user = await getCurrentUser();
    if (!user) return { error: "Unauthorized" as const };
    const [row] = await db
      .select({
        twoFactorEnabled: users.twoFactorEnabled,
        twoFactorSecret: users.twoFactorSecret,
      })
      .from(users)
      .where(eq(users.id, user.id))
      .limit(1);
    return {
      enabled: Boolean(row?.twoFactorEnabled && row?.twoFactorSecret),
    };
  } catch (error) {
    console.error("[auth] getTwoFactorStatus failed:", error);
    return { error: "Failed to load security settings" as const };
  }
}

export async function beginTwoFactorSetup(): Promise<TwoFactorSetupResult> {
  try {
    const user = await getCurrentUser();
    if (!user) return { error: "Unauthorized" as const };

    const [current] = await db
      .select({ twoFactorEnabled: users.twoFactorEnabled })
      .from(users)
      .where(eq(users.id, user.id))
      .limit(1);

    if (!current) return { error: "Account not found" as const };
    if (current.twoFactorEnabled) {
      return { error: "Two-factor authentication is already enabled." as const };
    }

    const secret = generateTotpSecret();
    await db
      .update(users)
      .set({ twoFactorSecret: secret, updatedAt: new Date() })
      .where(eq(users.id, user.id));

    const issuer =
      process.env.NEXT_PUBLIC_APP_NAME || "Amir Islamic Collection";
    return {
      success: true as const,
      secret,
      uri: buildTotpUri({ secret, accountName: user.email, issuer }),
      issuer,
      account: user.email,
    };
  } catch (error) {
    console.error("[auth] beginTwoFactorSetup failed:", error);
    return {
      error: "Failed to start two-factor setup. Please try again." as const,
    };
  }
}

export async function enableTwoFactor(formData: FormData) {
  try {
    const user = await getCurrentUser();
    if (!user) return { error: "Unauthorized" as const };

    const hdrs = await headers();
    const ip = getClientIp(hdrs);
    const rl = await rateLimit(`2fa-enable:${ip}`, 10, 15 * 60_000, {
      failClosed: true,
    });
    if (!rl.success) {
      return { error: "Too many attempts. Please try again later." as const };
    }

    const code = String(formData.get("code") || "").trim();
    if (!/^\d{6}$/.test(code)) {
      return {
        error: "Enter the 6-digit code from your authenticator app." as const,
      };
    }

    const [row] = await db
      .select({ twoFactorSecret: users.twoFactorSecret })
      .from(users)
      .where(eq(users.id, user.id))
      .limit(1);

    if (!row?.twoFactorSecret) {
      return { error: "Start two-factor setup again." as const };
    }
    if (!verifyTotp(row.twoFactorSecret, code)) {
      return { error: "Invalid authentication code. Please try again." as const };
    }

    await db
      .update(users)
      .set({ twoFactorEnabled: true, updatedAt: new Date() })
      .where(eq(users.id, user.id));

    return { success: true as const };
  } catch (error) {
    console.error("[auth] enableTwoFactor failed:", error);
    return {
      error: "Failed to enable two-factor authentication." as const,
    };
  }
}

export async function disableTwoFactor(formData: FormData) {
  try {
    const user = await getCurrentUser();
    if (!user) return { error: "Unauthorized" as const };

    const hdrs = await headers();
    const ip = getClientIp(hdrs);
    const rl = await rateLimit(`2fa-disable:${ip}`, 10, 15 * 60_000, {
      failClosed: true,
    });
    if (!rl.success) {
      return { error: "Too many attempts. Please try again later." as const };
    }

    const password = String(formData.get("password") || "");
    const code = String(formData.get("code") || "").trim();

    const [row] = await db
      .select({
        password: users.password,
        twoFactorEnabled: users.twoFactorEnabled,
        twoFactorSecret: users.twoFactorSecret,
      })
      .from(users)
      .where(eq(users.id, user.id))
      .limit(1);

    if (!row?.twoFactorEnabled) {
      return { error: "Two-factor authentication is not enabled." as const };
    }

    // Accept either the account password or a current TOTP code. OAuth-only
    // accounts without a password must use the authenticator code.
    let verified = false;
    if (password && row.password) {
      verified = await verifyPassword(password, row.password);
    }
    if (!verified && code && row.twoFactorSecret) {
      verified = verifyTotp(row.twoFactorSecret, code);
    }

    if (!verified) {
      return { error: "Incorrect password or authentication code." as const };
    }

    await db
      .update(users)
      .set({
        twoFactorEnabled: false,
        twoFactorSecret: null,
        updatedAt: new Date(),
      })
      .where(eq(users.id, user.id));

    return { success: true as const };
  } catch (error) {
    console.error("[auth] disableTwoFactor failed:", error);
    return {
      error: "Failed to disable two-factor authentication." as const,
    };
  }
}

export async function resendVerificationEmail(formData: FormData) {
  try {
    const hdrs = await headers();
    const ip = getClientIp(hdrs);
    const rl = await rateLimit(`resend-verification:${ip}`, 3, 3_600_000, { failClosed: true });
    if (!rl.success) return { error: "Too many requests. Please try again later." };

    const email = String(formData.get("email") || "").trim().toLowerCase();
    if (!email) return { error: "Email is required" };

    const [user] = await db
      .select({ id: users.id, email: users.email, emailVerified: users.emailVerified, password: users.password })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);

    // Do not reveal whether an account exists or is already verified.
    if (!user || user.emailVerified || !user.password) return { success: true };

    await db
      .delete(verificationTokens)
      .where(
        and(
          eq(verificationTokens.email, user.email),
          eq(verificationTokens.type, "email_verification")
        )
      );
    const sent = await issueEmailVerification(user.email);
    if (!sent) {
      return { error: "Could not send the verification email. Please try again." };
    }

    return { success: true };
  } catch (error) {
    console.error("[auth] resendVerificationEmail failed:", error);
    return { error: "Failed to resend verification email. Please try again." };
  }
}

export async function logout() {
  await clearSession();
  revalidatePath("/");
}

export async function forgotPassword(formData: FormData) {
  try {
    const hdrs = await headers();
    const ip = getClientIp(hdrs);
    const rl = await rateLimit(`forgot-password:${ip}`, 3, 3_600_000, { failClosed: true });
    if (!rl.success) return { error: "Too many password reset requests. Please try again later." };

    const email = formData.get("email") as string;
    if (!email) return { error: "Email is required" };

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.email, email))
      .limit(1);

    if (!user) {
      return { success: true };
    }

    const token = uuidv4();
    await db.insert(verificationTokens).values({
      id: uuidv4(),
      email,
      token,
      type: "password_reset",
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });

    const resetUrl = `${process.env.NEXT_PUBLIC_APP_URL}/reset-password?token=${token}`;
    await sendEmail({
      to: email,
      subject: "Reset your password",
      html: `<p>Click <a href="${resetUrl}">here</a> to reset your password. This link expires in 1 hour.</p>`,
    });

    return { success: true };
  } catch (error) {
    console.error("[auth] forgotPassword failed:", error);
    return { error: "Failed to send reset email. Please try again." };
  }
}

export async function resetPassword(formData: FormData) {
  try {
    const hdrs = await headers();
    const ip = getClientIp(hdrs);
    const rl = await rateLimit(`reset-password:${ip}`, 5, 3_600_000, { failClosed: true });
    if (!rl.success) return { error: "Too many password reset attempts. Please try again later." };

    const token = formData.get("token") as string;
    const password = formData.get("password") as string;

    if (!token || !password || password.length < 8 || password.length > 128) {
      return { error: "Invalid token or invalid password (must be 8–128 characters)" };
    }

    const [vt] = await db
      .select()
      .from(verificationTokens)
      .where(
        and(
          eq(verificationTokens.token, token),
          eq(verificationTokens.type, "password_reset")
        )
      )
      .limit(1);

    if (!vt || vt.expiresAt < new Date()) {
      return { error: "Invalid or expired token" };
    }

    const hashed = await hashPassword(password);
    await db.update(users).set({ password: hashed }).where(eq(users.email, vt.email));
    // Invalidate all existing sessions so old session cookies can't stay valid
    const [targetUser] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, vt.email))
      .limit(1);
    if (targetUser) {
      await db.delete(sessions).where(eq(sessions.userId, targetUser.id));
    }
    await db.delete(verificationTokens).where(eq(verificationTokens.id, vt.id));

    revalidatePath("/login");
    return { success: true };
  } catch (error) {
    console.error("[auth] resetPassword failed:", error);
    return { error: "Password reset failed. Please try again." };
  }
}

export async function oauthLogin(provider: string) {
  try {
    const { v4: uuidv4 } = await import("uuid");
    const { getAuthorizationUrl, OAUTH_STATE_COOKIE, OAUTH_STATE_MAX_AGE } = await import("@/lib/oauth");

    const config = (await import("@/lib/oauth")).providers[provider];
    if (!config || !config.clientId) {
      return { error: "OAuth is not configured for this provider" };
    }

    // Generate CSRF state token
    const state = uuidv4();

    // Set state cookie (httpOnly, secure in production, sameSite lax, short-lived)
    const cookieStore = await cookies();
    cookieStore.set(OAUTH_STATE_COOKIE, state, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: OAUTH_STATE_MAX_AGE,
      path: "/",
    });

    const url = getAuthorizationUrl(provider, state);
    return { url };
  } catch (error) {
    console.error("[auth] oauthLogin failed:", error);
    return { error: "Failed to initiate sign-in. Please try again." };
  }
}

export async function deleteAccount() {
  try {
    const user = await getCurrentUser();
    if (!user) return { error: "Unauthorized" };

    await withRLS(user, async (tx) => {
      // Anonymize the user record so orders remain intact for legal/accounting
      const anonymizedEmail = `deleted-${user.id}@anonymized.invalid`;
      const result = await tx
        .update(users)
        .set({
          name: "Deleted Account",
          email: anonymizedEmail,
          phone: null,
          bio: null,
          image: null,
          password: null,
          updatedAt: new Date(),
        })
        .where(eq(users.id, user.id));

      if (result.rowCount === 0) {
        throw new Error("No rows affected - deletion failed");
      }

      // Delete all cascade-able user data
      await tx.delete(sessions).where(eq(sessions.userId, user.id));
      await tx.delete(notifications).where(eq(notifications.userId, user.id));
      await tx.delete(wishlists).where(eq(wishlists.userId, user.id));
      await tx.delete(reviews).where(eq(reviews.userId, user.id));
      await tx.delete(sellerProfiles).where(eq(sellerProfiles.userId, user.id));
      // cart cascades to cart_items
      await tx.delete(cart).where(eq(cart.userId, user.id));

      // Orders are retained (legal/accounting), and orders.shipping_address_id /
      // billing_address_id reference addresses with NO onDelete cascade — so only
      // delete addresses that are not referenced by this user's retained orders.
      const orderAddressRows = await tx
        .select({
          shippingAddressId: orders.shippingAddressId,
          billingAddressId: orders.billingAddressId,
        })
        .from(orders)
        .where(eq(orders.userId, user.id));

      const referencedAddressIds = new Set<string>();
      for (const row of orderAddressRows) {
        if (row.shippingAddressId) referencedAddressIds.add(row.shippingAddressId);
        if (row.billingAddressId) referencedAddressIds.add(row.billingAddressId);
      }

      if (referencedAddressIds.size > 0) {
        await tx.delete(addresses).where(
          and(
            eq(addresses.userId, user.id),
            notInArray(addresses.id, [...referencedAddressIds])
          )
        );
      } else {
        await tx.delete(addresses).where(eq(addresses.userId, user.id));
      }
    });

    revalidatePath("/");
    revalidatePath("/admin/customers");
    return { success: true };
  } catch (error) {
    console.error("[auth] deleteAccount failed:", error);
    return { error: "Account deletion failed. Please try again." };
  } finally {
    // Ensure the session cookie is cleared regardless of any partial failure
    try {
      await clearSession();
    } catch {
      // ignore — user is either logged out or account is intact
    }
  }
}

export async function updateProfile(formData: FormData) {
  try {
    const user = await getCurrentUser();
    if (!user) return { error: "Unauthorized" };

    const parsed = profileSchema.safeParse({
      name: (formData.get("name") as string) || undefined,
      phone: (formData.get("phone") as string) || undefined,
      bio: (formData.get("bio") as string) || undefined,
    });
    if (!parsed.success) {
      return { error: "Invalid profile data", details: parsed.error.flatten().fieldErrors };
    }

    await db
      .update(users)
      .set({
        name: parsed.data.name,
        phone: parsed.data.phone ?? null,
        bio: parsed.data.bio ?? null,
        updatedAt: new Date(),
      })
      .where(eq(users.id, user.id));

    revalidatePath("/account");
    return { success: true };
  } catch (error) {
    console.error("[auth] updateProfile failed:", error);
    return { error: "Update failed. Please try again." };
  }
}

export async function changePassword(formData: FormData) {
  try {
    const user = await getCurrentUser();
    if (!user) return { error: "Unauthorized" };

    const currentPassword = formData.get("currentPassword") as string;
    const newPassword = formData.get("newPassword") as string;

    if (!currentPassword || !newPassword) {
      return { error: "Current and new password are required" };
    }
    if (newPassword.length < 8 || newPassword.length > 128) {
      return { error: "New password must be 8–128 characters" };
    }

    // Fetch the stored hash (getCurrentUser doesn't include password)
    const [userRecord] = await db
      .select({ password: users.password })
      .from(users)
      .where(eq(users.id, user.id))
      .limit(1);

    if (!userRecord?.password) {
      return { error: "Unable to verify current password" };
    }

    const valid = await verifyPassword(currentPassword, userRecord.password);
    if (!valid) {
      return { error: "Current password is incorrect" };
    }

    const hashed = await hashPassword(newPassword);
    await db.update(users).set({ password: hashed, updatedAt: new Date() }).where(eq(users.id, user.id));

    // Invalidate all other sessions
    await db.delete(sessions).where(
      and(eq(sessions.userId, user.id))
    );
    // Recreate current session so the user isn't logged out
    await createSession(user.id);

    return { success: true };
  } catch (error) {
    console.error("[auth] changePassword failed:", error);
    return { error: "Password change failed. Please try again." };
  }
}
