import "server-only";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "pg";

/** One transaction and lock ensure concurrent deploys cannot apply a migration twice. */
export async function migrateContent(pool: Pool, directory = join(process.cwd(), "db/migrations")): Promise<string[]> {
    const files = (await readdir(directory)).filter(name => /^\d+_[a-z0-9_]+\.sql$/.test(name)).sort();
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtext('spa-portfolio:garden:migrations'))");
        await client.query("CREATE SCHEMA IF NOT EXISTS garden");
        await client.query(`CREATE TABLE IF NOT EXISTS garden.schema_migrations (
            name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
        )`);
        const applied = await client.query<{ name: string; checksum: string }>("SELECT name, checksum FROM garden.schema_migrations");
        const checksums = new Map(applied.rows.map(row => [row.name, row.checksum]));
        if (applied.rows.some(row => !files.includes(row.name))) throw new Error("An applied migration is missing from disk");
        const completed: string[] = [];
        for (const file of files) {
            const sql = await readFile(join(directory, file), "utf8");
            const checksum = createHash("sha256").update(sql).digest("hex");
            if (checksums.has(file)) {
                if (checksums.get(file) !== checksum) throw new Error(`Applied migration ${file} has changed`);
                continue;
            }
            await client.query(sql);
            await client.query("INSERT INTO garden.schema_migrations(name, checksum) VALUES ($1, $2)", [file, checksum]);
            completed.push(file);
        }
        await client.query("COMMIT");
        return completed;
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally { client.release(); }
}
