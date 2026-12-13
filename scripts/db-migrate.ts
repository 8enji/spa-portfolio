import { migrateContent } from "../src/lib/content/migrate";
import { createContentPool } from "../src/lib/content/pool";

async function main() {
    const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
    if (!url) throw new Error("Set DATABASE_URL_UNPOOLED (Neon) or DATABASE_URL (local Postgres) before migrating");
    if (new URL(url).hostname.includes("-pooler")) throw new Error("Migrations require Neon's direct, unpooled connection URL");
    const pool = createContentPool(url);
    try {
        const applied = await migrateContent(pool);
        console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Content schema is up to date");
    } finally { await pool.end(); }
}

main().catch(error => {
    // Avoid accidentally printing a connection URL from a driver error.
    console.error(error instanceof Error && !error.message.includes("://") ? error.message : "Database migration failed");
    process.exitCode = 1;
});
