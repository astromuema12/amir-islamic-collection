import "dotenv/config";
import { getDb } from "@/lib/db";
import { migrate } from "drizzle-orm/neon-http/migrator";

async function main() {
  const db = getDb();
  await migrate(db, { migrationsFolder: "./drizzle" });
  console.log("Migration complete");
  // Let Node exit naturally. Calling process.exit() here races with the
  // HTTP client's async handles on Windows and can abort with a libuv
  // assertion even though the migration succeeded.
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
