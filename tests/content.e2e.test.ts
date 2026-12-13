import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ZodError } from "zod";
import { createGardenPool } from "../src/lib/garden/pool";
import { migrateGarden } from "../src/lib/garden/migrate";
import { GardenRepository } from "../src/lib/garden/repository";
import { GardenError } from "../src/lib/garden/errors";
import { extractGardenLinks } from "../src/lib/garden/links";
import type { DraftInput, EditorNote } from "../src/lib/garden/validation";
import { ContentRepository } from "../src/lib/content/repository";
import { PublishedContentReader } from "../src/lib/content/published";
import { extractContentLinks } from "../src/lib/content/links";
import type { DraftInput as ContentDraftInput, EditorEntry } from "../src/lib/content/validation";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || !/_(test|e2e)$/.test(new URL(databaseUrl).pathname)) throw new Error("A dedicated TEST_DATABASE_URL is required");
const runtimeDatabaseUrl = process.env.TEST_DATABASE_URL_POOLED ?? databaseUrl;
const pool = createGardenPool(runtimeDatabaseUrl);
const migrationPool = createGardenPool(databaseUrl);
const garden = new GardenRepository(pool);
const content = new ContentRepository(pool);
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
const contentApi = (path = "") => fetch(`${baseUrl}/api/content/${path}`, { redirect: "manual" });
async function createContent(input: ContentDraftInput): Promise<EditorEntry> {
    const entry = await content.createEntry(input);
    ids.add(entry.id);
    return entry;
}
const outgoing = async (slug: string) => (await garden.getOutgoingLinks(slug)).map(({ slug, resolvedSlug }) => ({ slug, resolvedSlug }));
async function copyMigrations(directory: string) {
    for (const file of (await readdir("db/migrations")).filter(name => name.endsWith(".sql"))) {
        await writeFile(join(directory, file), await readFile(join("db/migrations", file), "utf8"));
    }
}

before(async () => {
    // Two deployment processes can safely attempt the same migrations.
    const applied = await Promise.all([migrateGarden(migrationPool), migrateGarden(migrationPool)]);
    const files = (await readdir("db/migrations")).filter(name => name.endsWith(".sql"));
    assert.ok(applied.flat().length <= files.length);
    assert.equal(new Set(applied.flat()).size, applied.flat().length);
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
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        await client.query("DELETE FROM content.entries WHERE id = ANY($1::uuid[])", [[...ids]]);
        await client.query("DELETE FROM content.tags WHERE slug LIKE $1 AND NOT EXISTS (SELECT 1 FROM content.entry_tags WHERE tag_slug = content.tags.slug)", [`${prefix}-%`]);
        await client.query("UPDATE content.publication_state SET generation = generation + 1 WHERE id = true");
        await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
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
    assert.deepEqual(await outgoing(source.slug), [{ slug: original, resolvedSlug: target.slug }]);
    const response = await api(`notes/${original}`);
    assert.equal(response.status, 308);
    assert.equal(response.headers.get("location"), `/api/garden/notes/${target.slug}`);
    assert.equal((await garden.getPublishedNote(original))?.note.slug, target.slug);
    await assert.rejects(create("target"), hasCode("CONFLICT"));
});

test("replaces published links and resolves links to targets created later", async () => {
    const targetSlug = `${prefix}-future`;
    let source = await publish("late-source", { body: `[Future](/garden/${targetSlug})` });
    assert.deepEqual(await outgoing(source.slug), [{ slug: targetSlug, resolvedSlug: null }]);
    const target = await publish("future");
    assert.deepEqual((await garden.getBacklinks(target.slug)).map(note => note.id), [source.id]);
    source = await garden.saveDraft(source.id, mockDraft("late-source", { body: "The link was removed." }), source.version);
    assert.equal((await garden.getBacklinks(target.slug)).length, 1);
    await garden.publishNote(source.id, source.version);
    assert.deepEqual(await garden.getBacklinks(target.slug), []);
    assert.deepEqual(await outgoing(source.slug), []);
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
    assert.deepEqual(await outgoing(source.slug), [{ slug: target.slug, resolvedSlug: null }]);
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
    const generation = await content.getPublicationGeneration();
    const triggerName = `reject_publish_${prefix.replaceAll("-", "_")}`;
    await pool.query(`CREATE FUNCTION garden.${triggerName}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.slug = '${prefix}-rollback-new' THEN RAISE EXCEPTION 'test publish failure'; END IF; RETURN NEW; END; $$;
        CREATE TRIGGER ${triggerName} BEFORE UPDATE ON content.entries FOR EACH ROW EXECUTE FUNCTION garden.${triggerName}()`);
    try { await assert.rejects(garden.publishNote(note.id, safeDraft.version)); }
    finally {
        await pool.query(`DROP TRIGGER ${triggerName} ON content.entries; DROP FUNCTION garden.${triggerName}()`);
    }
    assert.deepEqual(await garden.getPublishedNote(note.slug), live);
    assert.equal((await garden.getEditorNote(note.id)).version, safeDraft.version);
    assert.equal(await garden.getPublishedNote(`${prefix}-rollback-new`), null);
    assert.deepEqual((await garden.getBacklinks(occupied.slug)).map(value => value.id), [note.id]);
    assert.equal((await garden.listPublishedNotes({ tag: `${prefix}-changed` })).items.length, 0);
    assert.equal(await content.getPublicationGeneration(), generation, "failed publication preserves the cache fence");

    // Also fail after the generation increment itself, proving that both the
    // completed public writes and their invalidation roll back together.
    await pool.query(`CREATE FUNCTION garden.${triggerName}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'test invalidation failure'; END; $$;
        CREATE TRIGGER ${triggerName} AFTER UPDATE ON content.publication_state FOR EACH ROW EXECUTE FUNCTION garden.${triggerName}()`);
    try { await assert.rejects(garden.publishNote(note.id, safeDraft.version)); }
    finally {
        await pool.query(`DROP TRIGGER ${triggerName} ON content.publication_state; DROP FUNCTION garden.${triggerName}()`);
    }
    assert.equal(await content.getPublicationGeneration(), generation);
    assert.deepEqual(await garden.getPublishedNote(note.slug), live);
    assert.equal((await garden.getEditorNote(note.id)).version, safeDraft.version);
});

test("revisions are immutable, restorable, and cannot be attached to another note", async () => {
    let note = await publish("history", { body: "Original text" });
    const originalRevision = note.draftRevisionId;
    const other = await create("other-history");
    note = await garden.saveDraft(note.id, mockDraft("history", { body: "Revised text" }), note.version);
    note = await garden.publishNote(note.id, note.version);
    await assert.rejects(pool.query("UPDATE content.revisions SET body = 'tampered' WHERE id = $1", [originalRevision]), { code: "23514" });
    await assert.rejects(pool.query("UPDATE content.entries SET published_revision_id = $2 WHERE id = $1", [note.id, other.draftRevisionId]), { code: "23503" });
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

test("two reader caches immediately observe aliases, links, tags, and visibility after separate repository writes", async () => {
    let target = await create("cached-target");
    const oldSlug = target.slug;
    let source = await publish("cached-source", { body: `[target](/garden/${oldSlug})`, tags: [`${prefix}-cached`] });
    const readers = [new PublishedContentReader(content), new PublishedContentReader(new ContentRepository(pool))];
    for (const reader of readers) {
        assert.equal(await reader.getDocument("garden_note", oldSlug), null);
        assert.equal((await reader.getDocument("garden_note", source.slug))!.links[0].resolvedSlug, null);
        await reader.getIndex({ kind: "garden_note", tag: `${prefix}-cached` });
        await reader.listPublishedTags();
    }
    const beforeDraft = await content.getPublicationGeneration();
    target = await garden.saveDraft(target.id, mockDraft("cached-target", { body: "Published target" }), target.version);
    assert.equal(await content.getPublicationGeneration(), beforeDraft, "draft save retains published caches");
    target = await garden.publishNote(target.id, target.version);
    for (const reader of readers) {
        assert.equal((await reader.getDocument("garden_note", oldSlug))!.backlinks[0].id, source.id);
        assert.equal((await reader.getDocument("garden_note", source.slug))!.links[0].resolvedSlug, oldSlug);
    }
    target = await garden.saveDraft(target.id, mockDraft("cached-renamed", { body: "Renamed target" }), target.version);
    target = await garden.publishNote(target.id, target.version);
    for (const reader of readers) {
        const alias = await reader.getDocument("garden_note", oldSlug);
        assert.equal(alias!.redirect, true);
        assert.equal(alias!.entry.slug, target.slug);
        assert.equal((await reader.getDocument("garden_note", source.slug))!.links[0].resolvedSlug, target.slug);
    }
    source = await garden.unpublishNote(source.id, source.version);
    for (const reader of readers) {
        assert.deepEqual((await reader.getDocument("garden_note", target.slug))!.backlinks, []);
        assert.deepEqual((await reader.getIndex({ tag: `${prefix}-cached` })).items, []);
        assert.equal((await reader.listPublishedTags()).some(tag => tag.slug === `${prefix}-cached`), false);
    }
    target = await garden.archiveNote(target.id, target.version);
    for (const reader of readers) assert.equal(await reader.getDocument("garden_note", oldSlug), null);
    target = await garden.restoreNote(target.id, target.version);
    for (const reader of readers) assert.equal((await reader.getDocument("garden_note", target.slug))!.entry.body, "Renamed target");
    target = await garden.unpublishNote(target.id, target.version);
    for (const reader of readers) assert.equal(await reader.getDocument("garden_note", target.slug), null);
});

test("real server pages render safe Markdown and refresh warmed content across all types without rebuilding", async () => {
    for (const kind of ["garden_note", "blog_post", "music_review"] as const) {
        const slug = `${prefix}-html-${kind.replaceAll("_", "-")}`;
        const metadata = kind === "garden_note" ? { maturity: "seedling" as const } : kind === "blog_post" ? {} : { artist: "Test artist", album: "Test album", rating: 8 };
        const draft = { kind, slug, title: `HTML ${kind}`, body: `**Server-rendered content**\n\n<script>window.badMarkdown=1</script>\n\n[bad](javascript:alert(1))\n\n| A | B |\n| - | - |\n| 1 | 2 |`, metadata } as ContentDraftInput;
        let item = await createContent(draft);
        const path = item.path;
        assert.equal((await fetch(`${baseUrl}${path}`, { redirect: "manual" })).status, 404);
        item = await content.publishEntry(item.id, item.version);
        const response = await fetch(`${baseUrl}${path}`, { redirect: "manual" });
        assert.equal(response.status, 200);
        assert.match(response.headers.get("cache-control") ?? "", /no-store/);
        const html = await response.text();
        assert.match(html, /<strong>Server-rendered content<\/strong>/);
        assert.match(html, /<main[^>]+id="content"/);
        assert.match(html, /<table>/);
        assert.doesNotMatch(html, /<script>window\.badMarkdown/);
        assert.doesNotMatch(html, /href="javascript:/i);
        const index = path.slice(0, path.lastIndexOf("/"));
        assert.match(await (await fetch(`${baseUrl}${index}`)).text(), new RegExp(`HTML ${kind}`));
        assert.equal((await fetch(`${baseUrl}${index}?q=&tag=${kind === "garden_note" ? "&maturity=" : ""}`)).status, 200);
        // Both HTML and API have now been warmed in the separate Next process.
        assert.equal((await contentApi(`entries/${kind}/${slug}`)).status, 200);
        item = await content.saveDraft(item.id, { ...draft, body: "Published replacement" } as ContentDraftInput, item.version);
        item = await content.publishEntry(item.id, item.version);
        assert.match(await (await fetch(`${baseUrl}${path}`)).text(), /Published replacement/);
        item = await content.saveDraft(item.id, { ...draft, slug: `${slug}-renamed` } as ContentDraftInput, item.version);
        item = await content.publishEntry(item.id, item.version);
        const alias = await fetch(`${baseUrl}${path}`, { redirect: "manual" });
        assert.equal(alias.status, 308);
        assert.equal(alias.headers.get("location"), item.path);
        item = await content.archiveEntry(item.id, item.version);
        assert.equal((await fetch(`${baseUrl}${item.path}`)).status, 404);
        item = await content.restoreEntry(item.id, item.version);
        assert.equal((await fetch(`${baseUrl}${item.path}`)).status, 200);
        item = await content.unpublishEntry(item.id, item.version);
        assert.equal((await fetch(`${baseUrl}${item.path}`)).status, 404);
    }
});

test("missing publication state fails closed and rolls back publication", async () => {
    const item = await create("missing-state");
    const generation = await content.getPublicationGeneration();
    await pool.query("DELETE FROM content.publication_state WHERE id = true");
    try {
        await assert.rejects(content.getPublicationGeneration(), /unavailable/);
        assert.equal((await api("notes")).status, 503);
        await assert.rejects(garden.publishNote(item.id, item.version), /unavailable/);
        assert.equal((await garden.getEditorNote(item.id)).publishedRevisionId, null);
    } finally {
        await pool.query("INSERT INTO content.publication_state(id, generation) VALUES (true, $1)", [generation]);
    }
});

test("migration checksums detect drift without changing the recorded schema", async () => {
    const directory = await mkdtemp(join(tmpdir(), "garden-migration-e2e-"));
    try {
        await copyMigrations(directory);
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
        await copyMigrations(directory);
        await writeFile(join(directory, "004_invalid.sql"), `CREATE TABLE garden.${table}(id integer); SELECT missing_column;`);
        await assert.rejects(migrateGarden(migrationPool, directory), { code: "42703" });
        assert.equal((await pool.query("SELECT to_regclass($1) AS name", [`garden.${table}`])).rows[0].name, null);
        assert.equal((await pool.query("SELECT name FROM garden.schema_migrations WHERE name = '004_invalid.sql'")).rowCount, 0);
        assert.deepEqual(await migrateGarden(migrationPool), []);
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test("notes, posts, and reviews share publishing/search/topics while keeping URL namespaces and garden scope", async () => {
    const slug = `${prefix}-same-url`;
    const tag = `${prefix}-shared-topic`;
    let note = await create("same-url", { tags: [tag], maturity: "budding" });
    let post = await createContent({ kind: "blog_post", slug, title: "A field report", body: "Observations from a walk.",
        metadata: { coverImage: "/images/field.jpg", series: "Fieldnotes" }, tags: [tag] });
    let review = await createContent({ kind: "music_review", slug, title: "A listening report", body: "A spacious recording.",
        metadata: { artist: "Asterism", album: "Noctilucent", rating: 8.5, artwork: "https://example.com/cover.jpg",
            listeningLinks: [{ label: "Listen", url: "https://example.com/album" }] }, tags: [tag] });
    assert.equal((await contentApi(`entries/music_review/${slug}`)).status, 404);
    note = await garden.publishNote(note.id, note.version);
    post = await content.publishEntry(post.id, post.version);
    review = await content.publishEntry(review.id, review.version);
    const all = await (await contentApi(`entries?tag=${tag}`)).json();
    assert.equal(all.items.length, 3);
    assert.deepEqual(new Set(all.items.map((entry: { path: string }) => entry.path)),
        new Set([`/garden/${slug}`, `/blog/${slug}`, `/reviews/music/${slug}`]));
    assert.deepEqual((await content.listPublishedEntries({ kind: "music_review", q: "Asterism" })).items.map(entry => entry.id), [review.id]);
    assert.deepEqual((await content.listPublishedEntries({ q: "Noctilucent" })).items.map(entry => entry.id), [review.id]);
    assert.deepEqual((await content.listPublishedEntries({ q: "Fieldnotes" })).items.map(entry => entry.id), [post.id]);
    assert.deepEqual((await content.listPublishedEntries({ maturity: "budding", tag })).items.map(entry => entry.id), [note.id]);
    assert.equal((await content.listPublishedTags()).find(value => value.slug === tag)?.count, 3);
    assert.equal((await content.listPublishedTags("blog_post")).find(value => value.slug === tag)?.count, 1);
    assert.deepEqual((await (await api(`notes?tag=${tag}`)).json()).items.map((entry: { id: string }) => entry.id), [note.id]);
    assert.equal((await (await api(`notes/${slug}`)).json()).note.maturity, "budding");
    assert.equal((await (await api("tags")).json()).items.find((value: { slug: string }) => value.slug === tag).count, 1);
    assert.deepEqual((await content.listEditorEntries({ kind: "blog_post" })).map(entry => entry.id), [post.id]);
    const response = await contentApi(`entries/music_review/${slug}`);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const publicReview = (await response.json()).entry;
    assert.equal(publicReview.metadata.rating, 8.5);
    assert.equal("version" in publicReview, false);
    assert.equal("draftRevisionId" in publicReview, false);
    assert.equal("maturity" in publicReview, false);
});

test("review ratings, artist/artwork/listening links are private until publish and restore with the revision", async () => {
    const initial: ContentDraftInput = { kind: "music_review", slug: `${prefix}-review-metadata`, title: "An album review", body: "My listening notes.",
        metadata: { artist: "OriginalArtist", album: "A first album", rating: 9, artwork: "/images/original.jpg",
            listeningLinks: [{ label: "Original", url: "https://example.com/original" }] } };
    let review = await createContent(initial);
    review = await content.publishEntry(review.id, review.version);
    const originalId = review.draftRevisionId;
    const read = async () => (await (await contentApi(`entries/music_review/${review.slug}`)).json()).entry;
    const original = await read();
    review = await content.saveDraft(review.id, { ...initial, metadata: { artist: "UnreleasedArtist", album: "A second album", rating: 4,
        artwork: "/images/replacement.jpg", listeningLinks: [{ label: "Replacement", url: "https://example.com/replacement" }] } }, review.version);
    assert.deepEqual((await read()).metadata, original.metadata);
    assert.deepEqual((await content.listPublishedEntries({ q: "UnreleasedArtist" })).items, []);
    review = await content.publishEntry(review.id, review.version);
    assert.equal((await read()).metadata.rating, 4);
    assert.equal((await read()).metadata.artwork, "/images/replacement.jpg");
    assert.equal((await read()).metadata.listeningLinks[0].label, "Replacement");
    assert.equal((await read()).publishedAt, original.publishedAt);
    assert.deepEqual((await content.listPublishedEntries({ q: "OriginalArtist" })).items, []);
    review = await content.restoreRevision(review.id, originalId, review.version);
    assert.equal((await read()).metadata.rating, 4);
    review = await content.publishEntry(review.id, review.version);
    assert.deepEqual((await read()).metadata, original.metadata);
    assert.equal((await content.listRevisions(review.id)).length, 3);
});

test("blog cover images and series are revisioned rather than editing the live metadata", async () => {
    const input: ContentDraftInput = { kind: "blog_post", slug: `${prefix}-blog-metadata`, title: "A blog post", body: "A first post.",
        metadata: { coverImage: "/images/one.jpg", series: "OldSeries" } };
    let post = await createContent(input);
    post = await content.publishEntry(post.id, post.version);
    post = await content.saveDraft(post.id, { ...input, metadata: { coverImage: "/images/two.jpg", series: "NewSeries" } }, post.version);
    const original = await content.getPublishedEntry("blog_post", post.slug);
    assert.ok(original?.entry.kind === "blog_post");
    assert.equal(original.entry.metadata.coverImage, "/images/one.jpg");
    assert.deepEqual((await content.listPublishedEntries({ q: "NewSeries" })).items, []);
    await content.publishEntry(post.id, post.version);
    const published = await content.getPublishedEntry("blog_post", post.slug);
    assert.ok(published?.entry.kind === "blog_post");
    assert.equal(published.entry.metadata.coverImage, "/images/two.jpg");
    assert.deepEqual((await content.listPublishedEntries({ q: "NewSeries" })).items.map(entry => entry.id), [post.id]);
});

test("cross-type links resolve by kind, survive review renames, and hide unpublished sources and targets", async () => {
    const slug = `${prefix}-cross-target`;
    let note = await create("cross-target");
    note = await garden.publishNote(note.id, note.version);
    const reviewInput: ContentDraftInput = { kind: "music_review", slug, title: "Mock cross-type review", body: "A review.", metadata: { artist: "An artist", album: "An album" } };
    let review = await createContent(reviewInput);
    review = await content.publishEntry(review.id, review.version);
    const lateSlug = `${prefix}-late-blog`;
    let post = await createContent({ kind: "blog_post", slug: `${prefix}-cross-source`, title: "Mock cross-type post",
        body: `[Note](/garden/${slug}) [Review](/reviews/music/${slug}) [Again](/reviews/music/${slug}#section) [Later](/blog/${lateSlug})` });
    post = await content.publishEntry(post.id, post.version);
    assert.equal((await content.getOutgoingLinks("blog_post", post.slug)).length, 3);
    assert.deepEqual((await garden.getBacklinks(slug)).map(entry => entry.id), [post.id]);
    const noteResponse = await (await api(`notes/${slug}`)).json();
    assert.equal(noteResponse.backlinks[0].kind, "blog_post");
    assert.equal(noteResponse.backlinks[0].path, `/blog/${post.slug}`);
    assert.equal(await content.getPublishedEntry("blog_post", slug), null);
    const renamed = `${prefix}-renamed-review`;
    review = await content.saveDraft(review.id, { ...reviewInput, slug: renamed }, review.version);
    review = await content.publishEntry(review.id, review.version);
    const alias = await contentApi(`entries/music_review/${slug}`);
    assert.equal(alias.status, 308);
    assert.equal(alias.headers.get("location"), `/api/content/entries/music_review/${renamed}`);
    assert.equal((await api(`notes/${slug}`)).status, 200);
    await assert.rejects(createContent(reviewInput), hasCode("CONFLICT"));
    assert.deepEqual((await content.getBacklinks("music_review", renamed)).map(entry => entry.id), [post.id]);
    assert.equal((await content.getOutgoingLinks("blog_post", post.slug)).find(link => link.kind === "music_review")?.resolvedPath, `/reviews/music/${renamed}`);
    let late = await createContent({ kind: "blog_post", slug: lateSlug, title: "A late target", body: "It now exists." });
    await content.publishEntry(late.id, late.version);
    assert.equal((await content.getOutgoingLinks("blog_post", post.slug)).find(link => link.slug === lateSlug)?.resolvedPath, `/blog/${lateSlug}`);
    review = await content.archiveEntry(review.id, review.version);
    assert.equal((await content.getOutgoingLinks("blog_post", post.slug)).find(link => link.kind === "music_review")?.resolvedPath, null);
    assert.deepEqual(await content.getBacklinks("music_review", renamed), []);
    post = await content.unpublishEntry(post.id, post.version);
    assert.deepEqual(await garden.getBacklinks(slug), []);
    assert.equal((await contentApi(`entries/blog_post/${post.slug}`)).status, 404);
});

test("kind is immutable and the garden facade cannot read or mutate posts/reviews by ID", async () => {
    const input: ContentDraftInput = { kind: "blog_post", slug: `${prefix}-scope`, title: "A scoped post", body: "Post content." };
    let post = await createContent(input);
    post = await content.publishEntry(post.id, post.version);
    await assert.rejects(garden.getEditorNote(post.id), hasCode("NOT_FOUND"));
    await assert.rejects(garden.listRevisions(post.id), hasCode("NOT_FOUND"));
    await assert.rejects(garden.archiveNote(post.id, post.version), hasCode("NOT_FOUND"));
    await assert.rejects(garden.publishNote(post.id, post.version), hasCode("NOT_FOUND"));
    await assert.rejects(content.saveDraft(post.id, { ...input, kind: "music_review", metadata: { artist: "An artist", album: "An album" } }, post.version), hasCode("CONFLICT"));
    await assert.rejects(pool.query("UPDATE content.entries SET kind = 'music_review' WHERE id = $1", [post.id]), { code: "23514" });
    await assert.rejects(pool.query(`INSERT INTO content.revisions(entry_id, kind, title, slug, body, metadata)
        VALUES ($1, 'garden_note', 'Wrong kind', $2, '', '{"maturity":"seedling"}')`, [post.id, post.slug]), { code: "23503" });
    assert.equal(await garden.getPublishedNote(post.slug), null);
    assert.equal((await content.getEditorEntry(post.id)).version, post.version);
    assert.deepEqual((await garden.listEditorNotes()).map(entry => entry.id), []);
});

test("type-specific metadata is validated by the repository/database and generic APIs remain read-only", async () => {
    const base = { slug: `${prefix}-bad-metadata`, title: "An invalid entry", body: "A body." };
    const invalid: unknown[] = [
        { ...base, kind: "music_review" },
        { ...base, kind: "music_review", metadata: { artist: "A", album: "B", rating: 11 } },
        { ...base, kind: "music_review", metadata: { artist: "A", album: "B", rating: -1 } },
        { ...base, kind: "music_review", metadata: { artist: "", album: "B" } },
        { ...base, kind: "music_review", metadata: { artist: "A", album: "B", rating: "8" } },
        { ...base, kind: "music_review", metadata: { artist: "A", album: "B", listeningLinks: [{ label: "Unsafe", url: "javascript:alert(1)" }] } },
        { ...base, kind: "blog_post", metadata: { rating: 8 } },
        { ...base, kind: "blog_post", metadata: { coverImage: "javascript:alert(1)" } },
        { ...base, kind: "garden_note", metadata: { maturity: "finished" } },
        { ...base, kind: "garden_note", metadata: { maturity: "seedling", artist: "A" } },
    ];
    for (const input of invalid) await assert.rejects(createContent(input as ContentDraftInput), ZodError);
    const review = await createContent({ ...base, kind: "music_review", metadata: { artist: "A", album: "B" } });
    for (const metadata of [{ artist: "A", album: "B", rating: 11 }, { album: "B" }, { artist: "A", album: "B", listeningLinks: [null] }]) {
        await assert.rejects(pool.query(`INSERT INTO content.revisions(entry_id, kind, title, slug, body, metadata)
            VALUES ($1, 'music_review', 'Invalid snapshot', $2, '', $3)`, [review.id, review.slug, metadata]), { code: "23514" });
    }
    for (const path of ["entries?kind=poem", "entries?kind=blog_post&maturity=seedling", "entries?extra=bad", "entries/unknown/slug", "tags?kind=unknown"]) {
        assert.equal((await contentApi(path)).status, 400, path);
    }
    assert.equal((await contentApi(`entries/music_review/${review.slug}`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/api/content/entries`, { method: "POST", body: "{}" })).status, 405);
});

test("Markdown link parsing distinguishes all content namespaces and ignores examples/external URLs", () => {
    const markdown = `[note](/garden/shared) [post](/blog/shared#part) [review][album] [duplicate](/blog/shared?q=yes)

[album]: /reviews/music/shared/

\`[example](/blog/not-a-link)\`

![image](/reviews/music/not-a-link)

[external](https://example.com/blog/not-a-link) [nested](/blog/nested/slug)`;
    assert.deepEqual(extractContentLinks(markdown), [
        { kind: "blog_post", slug: "shared", path: "/blog/shared" },
        { kind: "garden_note", slug: "shared", path: "/garden/shared" },
        { kind: "music_review", slug: "shared", path: "/reviews/music/shared" },
    ]);
});

test("a populated original garden upgrades without losing IDs, revisions, dates, tags, aliases, links, or drafts", async () => {
    const name = `content_upgrade_${prefix.replaceAll("-", "_")}_test`;
    const directory = await mkdtemp(join(tmpdir(), "content-upgrade-e2e-"));
    let upgradePool: ReturnType<typeof createGardenPool> | undefined;
    let created = false;
    try {
        await migrationPool.query(`CREATE DATABASE "${name}"`);
        created = true;
        const url = new URL(databaseUrl!); url.pathname = `/${name}`;
        upgradePool = createGardenPool(url.toString());
        await writeFile(join(directory, "001_garden.sql"), await readFile("db/migrations/001_garden.sql", "utf8"));
        await migrateGarden(upgradePool, directory);
        const targetId = randomUUID(), sourceId = randomUUID(), targetRevision = randomUUID(), publicRevision = randomUUID(), draftRevision = randomUUID();
        const targetSlug = `${prefix}-legacy-target`, sourceSlug = `${prefix}-legacy-source`, alias = `${prefix}-legacy-alias`, tag = `${prefix}-legacy-tag`;
        const client = await upgradePool.connect();
        try {
            await client.query("BEGIN");
            await client.query("INSERT INTO garden.notes(id, slug) VALUES ($1, $2), ($3, $4)", [targetId, targetSlug, sourceId, sourceSlug]);
            await client.query(`INSERT INTO garden.note_revisions(id, note_id, title, slug, body, maturity, tags)
                VALUES ($1, $2, 'Legacy target', $3, 'A public target', 'budding', $8),
                       ($4, $5, 'Legacy source', $6, $9, 'seedling', $8),
                       ($7, $5, 'Private revision', $6, 'Unpublished xylophone', 'evergreen', $10)`,
            [targetRevision, targetId, targetSlug, publicRevision, sourceId, sourceSlug, draftRevision, [tag], `[target](/garden/${alias})`, [`${prefix}-private-legacy`]]);
            await client.query(`UPDATE garden.notes SET version = 3, draft_revision_id = CASE WHEN id = $1 THEN $3::uuid ELSE $5::uuid END,
                published_revision_id = CASE WHEN id = $1 THEN $3::uuid ELSE $4::uuid END,
                first_published_at = '2026-01-02T03:04:05Z', last_published_at = '2026-02-03T04:05:06Z' WHERE id IN ($1, $2)`,
            [targetId, sourceId, targetRevision, publicRevision, draftRevision]);
            await client.query("INSERT INTO garden.note_slugs(slug, note_id) VALUES ($1,$2), ($3,$2), ($4,$5)", [targetSlug, targetId, alias, sourceSlug, sourceId]);
            await client.query("INSERT INTO garden.tags(slug) VALUES ($1)", [tag]);
            await client.query("INSERT INTO garden.note_tags(note_id, tag_slug) VALUES ($1,$3), ($2,$3)", [targetId, sourceId, tag]);
            await client.query("INSERT INTO garden.note_links(source_note_id, target_slug) VALUES ($1,$2)", [sourceId, alias]);
            await client.query("COMMIT");
        } catch (error) { await client.query("ROLLBACK"); throw error; }
        finally { client.release(); }
        assert.deepEqual(await migrateGarden(upgradePool), ["002_shared_content.sql", "003_publication_cache.sql"]);
        const legacy = new GardenRepository(upgradePool);
        const shared = new ContentRepository(upgradePool);
        const migrated = await shared.getEditorEntry(sourceId);
        assert.equal(migrated.id, sourceId);
        assert.equal(migrated.kind, "garden_note");
        assert.equal(migrated.version, 3);
        assert.equal(migrated.draftRevisionId, draftRevision);
        assert.equal(migrated.publishedRevisionId, publicRevision);
        assert.deepEqual(migrated.draft.metadata, { maturity: "evergreen" });
        const published = await legacy.getPublishedNote(sourceSlug);
        assert.equal(published?.note.title, "Legacy source");
        assert.equal(published?.note.maturity, "seedling");
        assert.equal(published?.note.publishedAt.toISOString(), "2026-01-02T03:04:05.000Z");
        assert.equal(published?.note.updatedAt.toISOString(), "2026-02-03T04:05:06.000Z");
        assert.equal((await shared.listRevisions(sourceId)).length, 2);
        assert.equal((await legacy.getPublishedNote(alias))?.redirect, true);
        assert.deepEqual((await shared.getBacklinks("garden_note", targetSlug)).map(entry => entry.id), [sourceId]);
        assert.deepEqual(await legacy.listPublishedTags(), [{ slug: tag, count: 2 }]);
        assert.deepEqual((await shared.listPublishedEntries({ q: "xylophone" })).items, []);
        await assert.rejects(upgradePool.query("UPDATE content.revisions SET metadata = '{}' WHERE id = $1", [publicRevision]), { code: "23514" });
    } finally {
        if (upgradePool) await upgradePool.end();
        if (created) await migrationPool.query(`DROP DATABASE "${name}"`);
        await rm(directory, { recursive: true, force: true });
    }
});
