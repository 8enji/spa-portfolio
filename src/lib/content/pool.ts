import "server-only";
import { Pool } from "pg";
import { attachDatabasePool } from "@vercel/functions";
import { postgresCode } from "./errors";

export function createContentPool(connectionString: string): Pool {
    const pool = new Pool({
        connectionString,
        max: 4,
        idleTimeoutMillis: 5000,
        connectionTimeoutMillis: 10000,
        statement_timeout: 15000,
        query_timeout: 20000,
        maxLifetimeSeconds: 300,
        allowExitOnIdle: true,
        enableChannelBinding: true,
    });
    // Log only the error code; connection details and credentials must stay private.
    pool.on("error", error => console.error("[content] Idle connection failed", { code: postgresCode(error) }));
    if (process.env.VERCEL) attachDatabasePool(pool);
    return pool;
}

const globalPool = globalThis as typeof globalThis & { contentPool?: Pool };

export function getContentPool(): Pool {
    if (!globalPool.contentPool) {
        const url = process.env.DATABASE_URL;
        if (!url) throw new Error("DATABASE_URL is not configured");
        globalPool.contentPool = createContentPool(url);
    }
    return globalPool.contentPool;
}
