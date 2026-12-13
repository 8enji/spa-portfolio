import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";

async function main() {
    let url = process.env.TEST_DATABASE_URL;
    let container: string | undefined;
    try {
        if (!url) {
            container = `garden-db-e2e-${randomBytes(6).toString("hex")}`;
            const password = randomBytes(24).toString("hex");
            execFileSync("docker", ["run", "--rm", "--detach", "--name", container,
                "--publish", "127.0.0.1::5432", "--env", `POSTGRES_PASSWORD=${password}`,
                "--env", "POSTGRES_DB=garden_test", "postgres:17-alpine"], { stdio: ["ignore", "pipe", "inherit"] });
            const port = execFileSync("docker", ["port", container, "5432/tcp"], { encoding: "utf8" }).trim().split(":").at(-1);
            url = `postgresql://postgres:${password}@127.0.0.1:${port}/garden_test`;
            console.log("Started a disposable Postgres 17 database for end-to-end tests");
        }
        const parsed = new URL(url);
        if (!/_(test|e2e)$/.test(parsed.pathname)) throw new Error("TEST_DATABASE_URL must name a dedicated database ending in _test or _e2e");
        const identity = (value: string) => {
            const connection = new URL(value);
            return `${connection.hostname.replace(/-pooler(?=\.)/, "")}:${connection.port || "5432"}${connection.pathname}`;
        };
        if ([process.env.DATABASE_URL, process.env.DATABASE_URL_UNPOOLED].some(value => value && identity(value) === identity(url!))) {
            throw new Error("TEST_DATABASE_URL must be separate from the application's database URLs");
        }
        if (parsed.hostname.includes("-pooler")) throw new Error("Use the direct, unpooled connection URL for the test database");
        if (process.env.TEST_DATABASE_URL_POOLED && identity(process.env.TEST_DATABASE_URL_POOLED) !== identity(url)) {
            throw new Error("TEST_DATABASE_URL_POOLED must point to the same isolated test database");
        }
        const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 1000, enableChannelBinding: true });
        try {
            for (let attempt = 0; ; attempt++) {
                try { await pool.query("SELECT 1"); break; }
                catch {
                    if (attempt >= 59) throw new Error("Test database did not become ready");
                    await delay(500);
                }
            }
        } finally { await pool.end(); }
        const child = spawn(process.execPath, ["--conditions=react-server", "--import", "tsx", "--test", "--test-concurrency=1", "tests/content-cache.test.ts", "tests/content.e2e.test.ts"], {
            stdio: "inherit", env: { ...process.env, TEST_DATABASE_URL: url },
        });
        const code = await new Promise<number>((resolve, reject) => {
            child.on("error", reject);
            child.on("exit", value => resolve(value ?? 1));
        });
        process.exitCode = code;
    } finally {
        if (container) {
            try { execFileSync("docker", ["rm", "--force", container], { stdio: "ignore" }); }
            catch { console.error("Could not remove disposable test container", container); }
        }
    }
}

main().catch(error => {
    console.error(error instanceof Error && !error.message.includes("://") ? error.message : "Database end-to-end test setup failed");
    process.exitCode = 1;
});
