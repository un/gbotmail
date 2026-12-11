import { readFile } from "node:fs/promises";
import { getMigrations } from "better-auth/db/migration";
import { auth } from "../server/auth";
import { db } from "../server/config";

export async function migrate() {
  const migrations = await getMigrations(auth().options);
  await migrations.runMigrations();
  await db().query(await readFile("scripts/schema.sql", "utf8"));
}

if (process.argv[1]?.endsWith("/migrate.ts")) {
  migrate().finally(() => db().end());
}
