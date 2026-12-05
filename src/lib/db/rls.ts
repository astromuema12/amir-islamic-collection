import { db, getRlsDb } from "./index";
import { sql } from "drizzle-orm";

interface RlsUser {
  id: string;
  role: string;
}

const ROLE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/**
 * The connection authenticates as the database owner, which has BYPASSRLS.
 * To make row level security meaningful we switch to a restricted, non-owner
 * role for the duration of the transaction.
 *
 * `RLS_DB_ROLE` can override the role name, or be set to an empty string to
 * disable the switch (not recommended). It defaults to `app_rls`, which is
 * created by `npm run db:harden`.
 */
function getRlsRole(): string | null {
  const configured = process.env.RLS_DB_ROLE;
  if (configured === "") return null;

  const role = configured || "app_rls";
  if (!ROLE_NAME_PATTERN.test(role)) {
    throw new Error("RLS_DB_ROLE must be a valid PostgreSQL identifier");
  }
  return role;
}

export async function withRLS<T>(
  user: RlsUser,
  fn: (tx: typeof db) => Promise<T>
): Promise<T> {
  const rlsDb = getRlsDb();
  const role = getRlsRole();

  return rlsDb.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT set_config('app.current_user_id', ${user.id}::text, true)`
    );
    await tx.execute(
      sql`SELECT set_config('app.current_user_role', ${user.role}, true)`
    );

    if (role) {
      await tx.execute(sql.raw(`SET LOCAL ROLE "${role}"`));
    }

    return fn(tx as unknown as typeof db);
  });
}
