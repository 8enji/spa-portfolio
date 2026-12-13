import "server-only";
import type { Pool, PoolClient } from "pg";
import { ContentError, postgresCode } from "./errors";
import { extractContentLinks } from "./links";
import { entryPath } from "./paths";
import {
    draftSchema, listSchema, entryIdSchema, entryKindSchema, slugSchema, versionSchema,
    type Draft, type DraftInput, type EditorEntry, type ListInput,
    type PublicEntry, type PublicEntrySummary, type Revision, type EntryKind, type EntryLink,
} from "./validation";

type Database = Pick<PoolClient, "query">;
interface LockedEntry {
    id: string;
    kind: EntryKind;
    slug: string;
    version: number;
    draft_revision_id: string;
    archived_at: Date | null;
}
type EditorRow = Omit<EditorEntry, "draft" | "path"> & {
    draft: Omit<Revision, "createdAt"> & { createdAt: string };
};

const publicColumns = `n.id, n.kind, n.slug, r.title, r.summary, r.metadata, r.tags,
    n.created_at AS "createdAt", n.first_published_at AS "publishedAt", n.last_published_at AS "updatedAt"`;
const revisionColumns = `id, entry_id AS "entryId", kind, title, slug, summary, body, metadata, tags, created_at AS "createdAt"`;
const publicCondition = "n.published_revision_id IS NOT NULL AND n.archived_at IS NULL";
const withPath = <T extends { kind: EntryKind; slug: string }>(entry: T) => ({ ...entry, path: entryPath(entry.kind, entry.slug) });

/** All writes are server-only. Public methods explicitly select the published revision. */
export class ContentRepository {
    constructor(private readonly pool: Pool) {}

    async getPublicationGeneration(): Promise<string> {
        const { rows } = await this.pool.query<{ generation: string }>(
            "SELECT generation::text AS generation FROM content.publication_state WHERE id = true",
        );
        if (!rows[0] || !/^[1-9][0-9]*$/.test(rows[0].generation)) throw new Error("Publication state is unavailable");
        return rows[0].generation;
    }

    private async invalidatePublished(client: PoolClient): Promise<void> {
        const result = await client.query("UPDATE content.publication_state SET generation = generation + 1 WHERE id = true");
        if (result.rowCount !== 1) throw new Error("Publication state is unavailable");
    }

    private async transaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
        const client = await this.pool.connect();
        try {
            await client.query("BEGIN");
            const result = await run(client);
            await client.query("COMMIT");
            return result;
        } catch (error) {
            await client.query("ROLLBACK");
            if (postgresCode(error) === "23505") throw new ContentError("CONFLICT", "That slug is already reserved");
            throw error;
        } finally { client.release(); }
    }

    private async lockEntry(client: PoolClient, id: string, expectedVersion: number, allowArchived = false): Promise<LockedEntry> {
        entryIdSchema.parse(id);
        versionSchema.parse(expectedVersion);
        const { rows } = await client.query<LockedEntry>(
            "SELECT id, kind, slug, version, draft_revision_id, archived_at FROM content.entries WHERE id = $1 FOR UPDATE", [id],
        );
        const entry = rows[0];
        if (!entry) throw new ContentError("NOT_FOUND", "Entry not found");
        if (entry.version !== expectedVersion) throw new ContentError("CONFLICT", "This entry changed; reload before saving");
        if (entry.archived_at && !allowArchived) throw new ContentError("ARCHIVED", "Restore the archived entry first");
        return entry;
    }

    private async editorEntry(db: Database, id: string): Promise<EditorEntry> {
        const { rows } = await db.query<EditorRow>(`SELECT n.id, n.kind, n.slug, n.version,
            n.draft_revision_id AS "draftRevisionId", n.published_revision_id AS "publishedRevisionId",
            n.archived_at AS "archivedAt", jsonb_build_object(
                'id', r.id, 'entryId', r.entry_id, 'kind', r.kind, 'title', r.title, 'slug', r.slug,
                'summary', r.summary, 'body', r.body, 'metadata', r.metadata, 'tags', r.tags, 'createdAt', r.created_at
            ) AS draft FROM content.entries n JOIN content.revisions r ON r.id = n.draft_revision_id WHERE n.id = $1`, [id]);
        const row = rows[0];
        if (!row) throw new ContentError("NOT_FOUND", "Entry not found");
        return { ...withPath(row), draft: { ...row.draft, createdAt: new Date(row.draft.createdAt) } as Revision };
    }

    private async insertRevision(client: PoolClient, entryId: string, draft: Draft): Promise<string> {
        const { rows } = await client.query<{ id: string }>(`INSERT INTO content.revisions
            (entry_id, kind, title, slug, summary, body, metadata, tags) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [entryId, draft.kind, draft.title, draft.slug, draft.summary, draft.body, draft.metadata, draft.tags]);
        return rows[0].id;
    }

    private async writeDraft(client: PoolClient, id: string, draft: Draft): Promise<EditorEntry> {
        const revisionId = await this.insertRevision(client, id, draft);
        await client.query(`UPDATE content.entries SET draft_revision_id = $2, version = version + 1,
            updated_at = clock_timestamp() WHERE id = $1`, [id, revisionId]);
        return this.editorEntry(client, id);
    }

    async createEntry(input: DraftInput): Promise<EditorEntry> {
        const draft = draftSchema.parse(input);
        return this.transaction(async client => {
            const { rows } = await client.query<{ id: string }>("INSERT INTO content.entries(kind, slug) VALUES ($1, $2) RETURNING id", [draft.kind, draft.slug]);
            const id = rows[0].id;
            await client.query("INSERT INTO content.slugs(kind, slug, entry_id) VALUES ($1, $2, $3)", [draft.kind, draft.slug, id]);
            return this.writeDraft(client, id, draft);
        });
    }

    async getEditorEntry(id: string): Promise<EditorEntry> {
        return this.editorEntry(this.pool, entryIdSchema.parse(id));
    }

    async listEditorEntries(options: { kind?: EntryKind; limit?: number; offset?: number; includeArchived?: boolean } = {}): Promise<EditorEntry[]> {
        const { kind, limit, offset } = listSchema.parse({ kind: options.kind, limit: options.limit, offset: options.offset });
        const { rows } = await this.pool.query<{ id: string }>(`SELECT id FROM content.entries
            WHERE ($1::boolean OR archived_at IS NULL) AND ($2::text IS NULL OR kind = $2)
            ORDER BY updated_at DESC, id DESC LIMIT $3 OFFSET $4`, [options.includeArchived === true, kind ?? null, limit, offset]);
        return Promise.all(rows.map(row => this.editorEntry(this.pool, row.id)));
    }

    async saveDraft(id: string, input: DraftInput, expectedVersion: number): Promise<EditorEntry> {
        const draft = draftSchema.parse(input);
        return this.transaction(async client => {
            const entry = await this.lockEntry(client, id, expectedVersion);
            if (entry.kind !== draft.kind) throw new ContentError("CONFLICT", "Content kind cannot change");
            return this.writeDraft(client, id, draft);
        });
    }

    async listRevisions(id: string, options: { limit?: number; offset?: number } = {}): Promise<Revision[]> {
        entryIdSchema.parse(id);
        const { limit, offset } = listSchema.parse(options);
        const { rows } = await this.pool.query<Revision>(`SELECT ${revisionColumns} FROM content.revisions
            WHERE entry_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`, [id, limit, offset]);
        return rows;
    }

    async restoreRevision(id: string, revisionId: string, expectedVersion: number): Promise<EditorEntry> {
        entryIdSchema.parse(revisionId);
        return this.transaction(async client => {
            await this.lockEntry(client, id, expectedVersion);
            const { rows } = await client.query<Revision>(`SELECT ${revisionColumns} FROM content.revisions
                WHERE id = $1 AND entry_id = $2`, [revisionId, id]);
            if (!rows[0]) throw new ContentError("NOT_FOUND", "Revision not found");
            const { kind, title, slug, summary, body, metadata, tags } = rows[0];
            return this.writeDraft(client, id, draftSchema.parse({ kind, title, slug, summary, body, metadata, tags }));
        });
    }

    async publishEntry(id: string, expectedVersion: number): Promise<EditorEntry> {
        return this.transaction(async client => {
            const entry = await this.lockEntry(client, id, expectedVersion);
            const { draft } = await this.editorEntry(client, id);
            await client.query("INSERT INTO content.slugs(kind, slug, entry_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [draft.kind, draft.slug, id]);
            const reserved = await client.query<{ entry_id: string }>("SELECT entry_id FROM content.slugs WHERE kind = $1 AND slug = $2", [draft.kind, draft.slug]);
            if (reserved.rows[0].entry_id !== id) throw new ContentError("CONFLICT", "That slug is already reserved");

            await client.query("DELETE FROM content.entry_tags WHERE entry_id = $1", [id]);
            await client.query("DELETE FROM content.links WHERE source_entry_id = $1", [id]);
            if (draft.tags.length) {
                await client.query("INSERT INTO content.tags(slug) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING", [draft.tags]);
                await client.query("INSERT INTO content.entry_tags(entry_id, tag_slug) SELECT $1, unnest($2::text[])", [id, draft.tags]);
            }
            const links = extractContentLinks(draft.body);
            if (links.length) await client.query(`INSERT INTO content.links(source_entry_id, target_kind, target_slug)
                SELECT $1, kind, slug FROM jsonb_to_recordset($2::jsonb) AS link(kind text, slug text)`, [id, JSON.stringify(links)]);
            await client.query(`UPDATE content.entries SET slug = $2, published_revision_id = $3,
                first_published_at = coalesce(first_published_at, clock_timestamp()), last_published_at = clock_timestamp(),
                updated_at = clock_timestamp(), version = version + 1 WHERE id = $1`, [id, draft.slug, entry.draft_revision_id]);
            await this.invalidatePublished(client);
            return this.editorEntry(client, id);
        });
    }

    async unpublishEntry(id: string, expectedVersion: number): Promise<EditorEntry> {
        return this.transaction(async client => {
            await this.lockEntry(client, id, expectedVersion);
            await client.query("DELETE FROM content.links WHERE source_entry_id = $1", [id]);
            await client.query("DELETE FROM content.entry_tags WHERE entry_id = $1", [id]);
            await client.query(`UPDATE content.entries SET published_revision_id = NULL,
                updated_at = clock_timestamp(), version = version + 1 WHERE id = $1`, [id]);
            await this.invalidatePublished(client);
            return this.editorEntry(client, id);
        });
    }

    async archiveEntry(id: string, expectedVersion: number): Promise<EditorEntry> {
        return this.setArchived(id, expectedVersion, true);
    }

    async restoreEntry(id: string, expectedVersion: number): Promise<EditorEntry> {
        return this.setArchived(id, expectedVersion, false);
    }

    private async setArchived(id: string, expectedVersion: number, archived: boolean): Promise<EditorEntry> {
        return this.transaction(async client => {
            await this.lockEntry(client, id, expectedVersion, true);
            await client.query(`UPDATE content.entries SET archived_at = CASE WHEN $2 THEN clock_timestamp() ELSE NULL END,
                updated_at = clock_timestamp(), version = version + 1 WHERE id = $1`, [id, archived]);
            await this.invalidatePublished(client);
            return this.editorEntry(client, id);
        });
    }

    async listPublishedEntries(input: ListInput = {}): Promise<{ items: PublicEntrySummary[]; nextOffset: number | null }> {
        const { kind, q, tag, maturity, limit, offset } = listSchema.parse(input);
        const { rows } = await this.pool.query<PublicEntrySummary>(`SELECT ${publicColumns}
            FROM content.entries n JOIN content.revisions r ON r.id = n.published_revision_id
            WHERE ${publicCondition}
            AND ($1 = '' OR r.search_document @@ websearch_to_tsquery('english', $1))
            AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM content.entry_tags nt WHERE nt.entry_id = n.id AND nt.tag_slug = $2))
            AND ($3::text IS NULL OR (n.kind = 'garden_note' AND r.metadata->>'maturity' = $3))
            AND ($4::text IS NULL OR n.kind = $4)
            ORDER BY CASE WHEN $1 = '' THEN 0 ELSE ts_rank_cd(r.search_document, websearch_to_tsquery('english', $1)) END DESC,
                n.last_published_at DESC, n.id DESC LIMIT $5 OFFSET $6`, [q, tag ?? null, maturity ?? null, kind ?? null, limit + 1, offset]);
        return { items: rows.slice(0, limit).map(withPath), nextOffset: rows.length > limit ? offset + limit : null };
    }

    async getPublishedEntry(kind: EntryKind, slug: string): Promise<{ entry: PublicEntry; redirect: boolean } | null> {
        entryKindSchema.parse(kind);
        slugSchema.parse(slug);
        const { rows } = await this.pool.query<PublicEntry>(`SELECT ${publicColumns}, r.body
            FROM content.slugs s JOIN content.entries n ON n.id = s.entry_id
            JOIN content.revisions r ON r.id = n.published_revision_id WHERE s.kind = $1 AND s.slug = $2 AND ${publicCondition}`, [kind, slug]);
        return rows[0] ? { entry: withPath(rows[0]), redirect: rows[0].slug !== slug } : null;
    }

    async getBacklinks(kind: EntryKind, slug: string): Promise<PublicEntrySummary[]> {
        entryKindSchema.parse(kind);
        slugSchema.parse(slug);
        const { rows } = await this.pool.query<PublicEntrySummary>(`SELECT DISTINCT ${publicColumns}
            FROM content.links l JOIN content.slugs destination ON destination.slug = l.target_slug AND destination.kind = l.target_kind
            JOIN content.entries target ON target.id = destination.entry_id
            JOIN content.entries n ON n.id = l.source_entry_id
            JOIN content.revisions r ON r.id = n.published_revision_id
            WHERE target.id = (SELECT entry_id FROM content.slugs WHERE kind = $1 AND slug = $2)
            AND target.published_revision_id IS NOT NULL AND target.archived_at IS NULL
            AND n.id <> target.id AND ${publicCondition}
            ORDER BY "updatedAt" DESC, n.id`, [kind, slug]);
        return rows.map(withPath);
    }

    async getOutgoingLinks(kind: EntryKind, slug: string): Promise<EntryLink[]> {
        entryKindSchema.parse(kind);
        slugSchema.parse(slug);
        const { rows } = await this.pool.query<EntryLink>(`SELECT l.target_kind AS kind, l.target_slug AS slug,
            CASE WHEN target.published_revision_id IS NOT NULL AND target.archived_at IS NULL THEN target.slug ELSE NULL END AS "resolvedSlug"
            FROM content.links l JOIN content.entries n ON n.id = l.source_entry_id
            LEFT JOIN content.slugs destination ON destination.slug = l.target_slug AND destination.kind = l.target_kind
            LEFT JOIN content.entries target ON target.id = destination.entry_id
            WHERE n.id = (SELECT entry_id FROM content.slugs WHERE kind = $1 AND slug = $2) AND ${publicCondition} ORDER BY l.target_kind, l.target_slug`, [kind, slug]);
        return rows.map(row => ({ ...withPath(row), resolvedPath: row.resolvedSlug ? entryPath(row.kind, row.resolvedSlug) : null }));
    }

    async listPublishedTags(kind?: EntryKind): Promise<{ slug: string; count: number }[]> {
        if (kind !== undefined) entryKindSchema.parse(kind);
        const { rows } = await this.pool.query<{ slug: string; count: number }>(`SELECT nt.tag_slug AS slug, count(*)::int AS count
            FROM content.entry_tags nt JOIN content.entries n ON n.id = nt.entry_id
            WHERE ${publicCondition} AND ($1::text IS NULL OR n.kind = $1) GROUP BY nt.tag_slug ORDER BY nt.tag_slug`, [kind ?? null]);
        return rows;
    }
}
