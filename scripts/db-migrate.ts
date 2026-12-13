import { migrateGarden } from "../src/lib/garden/migrate";
import { createGardenPool } from "../src/lib/garden/pool";

async function main() {
    const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
    if (!url) throw new Error("Set DATABASE_URL_UNPOOLED (Neon) or DATABASE_URL (local Postgres) before migrating");
    if (new URL(url).hostname.includes("-pooler")) throw new Error("Migrations require Neon's direct, unpooled connection URL");
    const pool = createGardenPool(url);
    try {
        const applied = await migrateGarden(pool);
        console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Garden schema is up to date");
    } finally { await pool.end(); }
}

main().catch(error => {
    // Avoid accidentally printing a connection URL from a driver error.
    console.error(error instanceof Error && !error.message.includes("://") ? error.message : "Database migration failed");
    process.exitCode = 1;
});
