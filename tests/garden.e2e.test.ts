import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ZodError } from "zod";
import { createGardenPool } from "../src/lib/garden/pool";
import { migrateGarden } from "../src/lib/garden/migrate";
import { GardenRepository } from "../src/lib/garden/repository";
import { GardenError } from "../src/lib/garden/errors";
import { extractGardenLinks } from "../src/lib/garden/links";
import type { DraftInput, EditorNote } from "../src/lib/garden/validation";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || !/_(test|e2e)$/.test(new URL(databaseUrl).pathname)) throw new Error("A dedicated TEST_DATABASE_URL is required");
const runtimeDatabaseUrl = process.env.TEST_DATABASE_URL_POOLED ?? databaseUrl;
const pool = createGardenPool(runtimeDatabaseUrl);
const migrationPool = createGardenPool(databaseUrl);
const garden = new GardenRepository(pool);
const prefix = `e2e-${randomUUID().slice(0, 8)}`;
const ids = new Set<string>();
let server: ChildProcess | undefined;
let baseUrl: string;

function mockDraft(suffix: string, overrides: Partial<DraftInput> = {}): DraftInput {
    return { title: `Mock ${suffix}`, slug: `${prefix}-${suffix}`, summary: "A mock garden note for database testing.",
        body: "Learning grows through curiosity and observation.", maturity: "seedling", tags: [`${prefix}-learning`], ...overrides };
}

async function create(suffix: string, overrides: Partial<DraftInput> = {}): Promise<EditorNote> {
    const note = await garden.createNote(mockDraft(suffix, overrides));
    ids.add(note.id);
    return note;
}

async function publish(suffix: string, overrides: Partial<DraftInput> = {}): Promise<EditorNote> {
    const note = await create(suffix, overrides);
    return garden.publishNote(note.id, note.version);
}

const hasCode = (code: GardenError["code"]) => (error: unknown) => error instanceof GardenError && error.code === code;
const api = (path = "") => fetch(`${baseUrl}/api/garden/${path}`, { redirect: "manual" });

before(async () => {
    // Two deployment processes can safely attempt the same migrations.
    const applied = await Promise.all([migrateGarden(migrationPool), migrateGarden(migrationPool)]);
    assert.ok(applied.flat().length <= 1);
    assert.deepEqual(await migrateGarden(migrationPool), []);
    const socket = createServer();
    await new Promise<void>(resolve => socket.listen(0, "127.0.0.1", resolve));
    const address = socket.address();
    assert.ok(address && typeof address === "object");
    const port = address.port;
    await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
    baseUrl = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
        env: { ...process.env, DATABASE_URL: runtimeDatabaseUrl, DATABASE_URL_UNPOOLED: undefined }, stdio: ["ignore", "pipe", "pipe"],
    });
    // Do not print process output: a database error can contain credentials.
    server.stdout?.resume();
    server.stderr?.resume();
    server.on("error", () => {});
    for (let attempt = 0; ; attempt++) {
        if (server.exitCode !== null) throw new Error("Production test server exited before becoming ready");
        try { if ((await api("notes")).status === 200) break; } catch { /* Server is starting. */ }
        if (attempt >= 99) throw new Error("Production test server did not become ready");
        await delay(100);
    }
}, { timeout: 30000 });

afterEach(async () => {
    await pool.query("DELETE FROM garden.notes WHERE id = ANY($1::uuid[])", [[...ids]]);
    await pool.query("DELETE FROM garden.tags WHERE slug LIKE $1 AND NOT EXISTS (SELECT 1 FROM garden.note_tags WHERE tag_slug = garden.tags.slug)", [`${prefix}-%`]);
    ids.clear();
});

after(async () => {
    if (server && server.exitCode === null) {
        const closed = new Promise<void>(resolve => server!.once("exit", () => resolve()));
        server.kill("SIGTERM");
        await Promise.race([closed, delay(3000)]);
        if (server.exitCode === null) server.kill("SIGKILL");
    }
    await pool.end();
    await migrationPool.end();
});

test("publishes immediately through one running production server, with drafts hidden", async () => {
    let note = await create("lifecycle", { body: "Private xylophone draft", tags: [`${prefix}-private`] });
    assert.equal((await api(`notes/${note.slug}`)).status, 404);
    assert.deepEqual((await garden.listPublishedNotes({ q: "xylophone" })).items, []);
    assert.equal((await garden.listPublishedTags()).some(tag => tag.slug === `${prefix}-private`), false);
    note = await garden.publishNote(note.id, note.version);
    const firstResponse = await api(`notes/${note.slug}`);
    assert.equal(firstResponse.status, 200);
    assert.equal(firstResponse.headers.get("cache-control"), "no-store");
    const first = (await firstResponse.json()).note;
    assert.equal(first.body, "Private xylophone draft");
    assert.equal("draftRevisionId" in first, false);
    assert.equal("version" in first, false);
    note = await garden.saveDraft(note.id, mockDraft("lifecycle", { title: "Unpublished replacement", body: "Secret saxophone changes", tags: [`${prefix}-secret`] }), note.version);
    assert.equal((await (await api(`notes/${note.slug}`)).json()).note.body, first.body);
    assert.equal((await garden.listPublishedNotes({ q: "saxophone" })).items.length, 0);
    assert.equal((await garden.listPublishedTags()).some(tag => tag.slug === `${prefix}-secret`), false);
    note = await garden.publishNote(note.id, note.version);
    const current = (await (await api(`notes/${note.slug}`)).json()).note;
    assert.equal(current.body, "Secret saxophone changes");
    assert.equal(current.publishedAt, first.publishedAt);
    assert.ok(new Date(current.updatedAt) > new Date(first.updatedAt));
    assert.equal((await garden.listPublishedNotes({ q: "xylophone" })).items.length, 0);
    assert.equal((await garden.listPublishedNotes({ q: "saxophone" })).items[0].id, note.id);
});

test("preserves redirects and backlinks across repeated renames; old slugs cannot be stolen", async () => {
    let target = await publish("target");
    const original = target.slug;
    const source = await publish("source", { body: `[target](/garden/${original}) and [again](/garden/${original}#section)` });
    for (const suffix of ["target-renamed", "target-renamed-again"]) {
        target = await garden.saveDraft(target.id, mockDraft(suffix), target.version);
        target = await garden.publishNote(target.id, target.version);
    }
    assert.deepEqual((await garden.getBacklinks(target.slug)).map(note => note.id), [source.id]);
    assert.deepEqual(await garden.getOutgoingLinks(source.slug), [{ slug: original, resolvedSlug: target.slug }]);
    const response = await api(`notes/${original}`);
    assert.equal(response.status, 308);
    assert.equal(response.headers.get("location"), `/api/garden/notes/${target.slug}`);
    assert.equal((await garden.getPublishedNote(original))?.note.slug, target.slug);
    await assert.rejects(create("target"), hasCode("CONFLICT"));
});

test("replaces published links and resolves links to targets created later", async () => {
    const targetSlug = `${prefix}-future`;
    let source = await publish("late-source", { body: `[Future](/garden/${targetSlug})` });
    assert.deepEqual(await garden.getOutgoingLinks(source.slug), [{ slug: targetSlug, resolvedSlug: null }]);
    const target = await publish("future");
    assert.deepEqual((await garden.getBacklinks(target.slug)).map(note => note.id), [source.id]);
    source = await garden.saveDraft(source.id, mockDraft("late-source", { body: "The link was removed." }), source.version);
    assert.equal((await garden.getBacklinks(target.slug)).length, 1);
    await garden.publishNote(source.id, source.version);
    assert.deepEqual(await garden.getBacklinks(target.slug), []);
    assert.deepEqual(await garden.getOutgoingLinks(source.slug), []);
});

test("unpublish and archive remove notes, search results, backlinks, tags, and aliases from public reads", async () => {
    const target = await publish("visibility-target");
    let source = await publish("visibility-source", { body: `[Target](/garden/${target.slug}) nebulous`, tags: [`${prefix}-visibility`] });
    source = await garden.archiveNote(source.id, source.version);
    assert.equal((await api(`notes/${source.slug}`)).status, 404);
    assert.deepEqual(await garden.getBacklinks(target.slug), []);
    assert.deepEqual((await garden.listPublishedNotes({ q: "nebulous" })).items, []);
    assert.equal((await garden.listPublishedTags()).some(tag => tag.slug === `${prefix}-visibility`), false);
    assert.ok((await garden.listEditorNotes({ includeArchived: true })).some(note => note.id === source.id));
    assert.equal((await garden.listEditorNotes()).some(note => note.id === source.id), false);
    await assert.rejects(garden.saveDraft(source.id, mockDraft("visibility-source"), source.version), hasCode("ARCHIVED"));
    source = await garden.restoreNote(source.id, source.version);
    assert.equal((await api(`notes/${source.slug}`)).status, 200);
    source = await garden.unpublishNote(source.id, source.version);
    assert.equal((await api(`notes/${source.slug}`)).status, 404);
    assert.deepEqual(await garden.getBacklinks(target.slug), []);
    assert.equal((await garden.listPublishedTags()).some(tag => tag.slug === `${prefix}-visibility`), false);
    await garden.publishNote(source.id, source.version);
    assert.equal((await garden.getBacklinks(target.slug)).length, 1);
    await garden.archiveNote(target.id, target.version);
    assert.deepEqual(await garden.getBacklinks(target.slug), []);
    assert.deepEqual(await garden.getOutgoingLinks(source.slug), [{ slug: target.slug, resolvedSlug: null }]);
});

test("optimistic concurrency permits exactly one racing draft save and rejects a stale publish", async () => {
    const note = await create("concurrency");
    const results = await Promise.allSettled([
        garden.saveDraft(note.id, mockDraft("concurrency", { body: "Writer one" }), note.version),
        garden.saveDraft(note.id, mockDraft("concurrency", { body: "Writer two" }), note.version),
    ]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    const rejected = results.find(result => result.status === "rejected");
    assert.ok(rejected?.status === "rejected" && hasCode("CONFLICT")(rejected.reason));
    assert.equal((await garden.listRevisions(note.id)).length, 2);
    await assert.rejects(garden.publishNote(note.id, note.version), hasCode("CONFLICT"));
    assert.equal(await garden.getPublishedNote(note.slug), null);
});

test("a failed publish rolls back without changing the live revision, tags, links, or version", async () => {
    const occupied = await publish("occupied");
    let note = await publish("rollback", { body: `[occupied](/garden/${occupied.slug})`, tags: [`${prefix}-original`] });
    const live = await garden.getPublishedNote(note.slug);
    note = await garden.saveDraft(note.id, mockDraft("occupied", { body: "Would replace the links", tags: [`${prefix}-changed`] }), note.version);
    await assert.rejects(garden.publishNote(note.id, note.version), hasCode("CONFLICT"));
    assert.equal((await garden.getEditorNote(note.id)).version, note.version);
    assert.deepEqual(await garden.getPublishedNote(note.slug), live);
    assert.deepEqual((await garden.getBacklinks(occupied.slug)).map(value => value.id), [note.id]);
    assert.equal((await garden.listPublishedNotes({ tag: `${prefix}-original` })).items[0].id, note.id);

    // Fail after the publishing transaction has deleted old tags/links and inserted new ones.
    const safeDraft = await garden.saveDraft(note.id, mockDraft("rollback-new", { tags: [`${prefix}-changed`] }), note.version);
    const triggerName = `reject_publish_${prefix.replaceAll("-", "_")}`;
    await pool.query(`CREATE FUNCTION garden.${triggerName}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.slug = '${prefix}-rollback-new' THEN RAISE EXCEPTION 'test publish failure'; END IF; RETURN NEW; END; $$;
        CREATE TRIGGER ${triggerName} BEFORE UPDATE ON garden.notes FOR EACH ROW EXECUTE FUNCTION garden.${triggerName}()`);
    try { await assert.rejects(garden.publishNote(note.id, safeDraft.version)); }
    finally {
        await pool.query(`DROP TRIGGER ${triggerName} ON garden.notes; DROP FUNCTION garden.${triggerName}()`);
    }
    assert.deepEqual(await garden.getPublishedNote(note.slug), live);
    assert.equal((await garden.getEditorNote(note.id)).version, safeDraft.version);
    assert.equal(await garden.getPublishedNote(`${prefix}-rollback-new`), null);
    assert.deepEqual((await garden.getBacklinks(occupied.slug)).map(value => value.id), [note.id]);
    assert.equal((await garden.listPublishedNotes({ tag: `${prefix}-changed` })).items.length, 0);
});

test("revisions are immutable, restorable, and cannot be attached to another note", async () => {
    let note = await publish("history", { body: "Original text" });
    const originalRevision = note.draftRevisionId;
    const other = await create("other-history");
    note = await garden.saveDraft(note.id, mockDraft("history", { body: "Revised text" }), note.version);
    note = await garden.publishNote(note.id, note.version);
    await assert.rejects(pool.query("UPDATE garden.note_revisions SET body = 'tampered' WHERE id = $1", [originalRevision]), { code: "23514" });
    await assert.rejects(pool.query("UPDATE garden.notes SET published_revision_id = $2 WHERE id = $1", [note.id, other.draftRevisionId]), { code: "23503" });
    await assert.rejects(garden.restoreRevision(note.id, other.draftRevisionId, note.version), hasCode("NOT_FOUND"));
    note = await garden.restoreRevision(note.id, originalRevision, note.version);
    assert.notEqual(note.draftRevisionId, originalRevision);
    assert.equal(note.draft.body, "Original text");
    assert.equal((await garden.getPublishedNote(note.slug))?.note.body, "Revised text");
    await garden.publishNote(note.id, note.version);
    assert.equal((await garden.getPublishedNote(note.slug))?.note.body, "Original text");
    assert.equal((await garden.listRevisions(note.id)).length, 3);
    assert.equal((await garden.listRevisions(note.id, { limit: 1, offset: 1 })).length, 1);
});

test("search, maturity filters, deduplicated tags, and pagination query only published content", async () => {
    const one = await publish("search-one", { title: "Mycorrhizal networks", maturity: "evergreen", tags: [`${prefix}-forest`, `${prefix}-forest`] });
    const two = await publish("search-two", { body: "Observations of mycorrhizal fungi.", tags: [`${prefix}-forest`] });
    await create("search-private", { title: "Mycorrhizal secret", tags: [`${prefix}-forest`] });
    const response = await api(`notes?q=mycorrhizal&tag=${prefix}-forest&limit=1`);
    assert.equal(response.status, 200);
    const first = await response.json();
    assert.equal(first.items.length, 1);
    assert.equal(first.items[0].id, one.id); // Title matches outrank body matches.
    assert.equal(first.nextOffset, 1);
    const second = await (await api(`notes?q=mycorrhizal&tag=${prefix}-forest&limit=1&offset=1`)).json();
    assert.equal(second.items[0].id, two.id);
    assert.equal(second.nextOffset, null);
    assert.deepEqual((await garden.listPublishedNotes({ tag: `${prefix}-forest`, maturity: "evergreen" })).items.map(note => note.id), [one.id]);
    assert.equal((await (await api("tags")).json()).items.find((tag: { slug: string }) => tag.slug === `${prefix}-forest`).count, 2);
    assert.deepEqual((await garden.getEditorNote(one.id)).draft.tags, [`${prefix}-forest`]);
    assert.equal((await garden.listPublishedNotes({ q: "' OR 1=1 --" })).items.length, 0);
});

test("validates inputs, returns 404 for hidden/missing notes, and exposes no write HTTP endpoint", async () => {
    await assert.rejects(garden.createNote(mockDraft("bad", { slug: "../private" })), ZodError);
    await assert.rejects(garden.createNote(mockDraft("bad", { title: " " })), ZodError);
    await assert.rejects(garden.createNote(mockDraft("bad", { body: "🌱".repeat(250001) })), ZodError);
    for (const query of ["limit=0", "limit=101", "offset=-1", "maturity=finished", "extra=oops", `q=${"a".repeat(201)}`]) {
        assert.equal((await api(`notes?${query}`)).status, 400, query);
    }
    assert.equal((await api(`notes/${prefix}-missing`)).status, 404);
    assert.equal((await api("notes/not_valid")).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/garden/notes`, { method: "POST", body: "{}" })).status, 405);
    await assert.rejects(garden.getEditorNote(randomUUID()), hasCode("NOT_FOUND"));
});

test("extracts real Markdown links, including references, while ignoring code and external URLs", () => {
    const markdown = [
        "[one](/garden/first#heading) [duplicate](/garden/first?view=small)",
        "[ref][target] [encoded](/garden/%73econd/) [external](https://example.com/garden/no)",
        "[target]: /garden/third",
        "`[inline code](/garden/no)`", "```md", "[fenced code](/garden/no)", "```",
        "[bad](/garden/%GG) [nested](/garden/nested/path) ![image](/garden/no)",
    ].join("\n\n");
    assert.deepEqual(extractGardenLinks(markdown), ["first", "second", "third"]);
});

test("migration checksums detect drift without changing the recorded schema", async () => {
    const directory = await mkdtemp(join(tmpdir(), "garden-migration-e2e-"));
    try {
        const original = await readFile("db/migrations/001_garden.sql", "utf8");
        await writeFile(join(directory, "001_garden.sql"), `${original}\n-- changed after application\n`);
        await assert.rejects(migrateGarden(migrationPool, directory), /has changed/);
        assert.deepEqual(await migrateGarden(migrationPool), []);
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test("migration CLI is idempotent and a bad migration rolls back its DDL and history", async () => {
    const output = execFileSync(process.execPath, ["--conditions=react-server", "--import", "tsx", "scripts/db-migrate.ts"], {
        encoding: "utf8", env: { ...process.env, DATABASE_URL: databaseUrl, DATABASE_URL_UNPOOLED: databaseUrl },
    });
    assert.match(output, /schema is up to date/);
    const directory = await mkdtemp(join(tmpdir(), "garden-migration-failure-"));
    const table = `migration_rollback_${prefix.replaceAll("-", "_")}`;
    try {
        await writeFile(join(directory, "001_garden.sql"), await readFile("db/migrations/001_garden.sql", "utf8"));
        await writeFile(join(directory, "002_invalid.sql"), `CREATE TABLE garden.${table}(id integer); SELECT missing_column;`);
        await assert.rejects(migrateGarden(migrationPool, directory), { code: "42703" });
        assert.equal((await pool.query("SELECT to_regclass($1) AS name", [`garden.${table}`])).rows[0].name, null);
        assert.equal((await pool.query("SELECT name FROM garden.schema_migrations WHERE name = '002_invalid.sql'")).rowCount, 0);
        assert.deepEqual(await migrateGarden(migrationPool), []);
    } finally { await rm(directory, { recursive: true, force: true }); }
});
