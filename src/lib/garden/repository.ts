import "server-only";
import type { Pool, PoolClient } from "pg";
import { GardenError, postgresCode } from "./errors";
import { extractGardenLinks } from "./links";
import {
    draftSchema, listSchema, noteIdSchema, slugSchema, versionSchema,
    type Draft, type DraftInput, type EditorNote, type ListInput,
    type PublicNote, type PublicNoteSummary, type Revision,
} from "./validation";

type Database = Pick<PoolClient, "query">;
interface LockedNote {
    id: string;
    slug: string;
    version: number;
    draft_revision_id: string;
    archived_at: Date | null;
}
type EditorRow = Omit<EditorNote, "draft"> & {
    draft: Omit<Revision, "createdAt"> & { createdAt: string };
};

const publicColumns = `n.id, n.slug, r.title, r.summary, r.maturity, r.tags,
    n.created_at AS "createdAt", n.first_published_at AS "publishedAt", n.last_published_at AS "updatedAt"`;
const revisionColumns = `id, note_id AS "noteId", title, slug, summary, body, maturity, tags, created_at AS "createdAt"`;
const publicCondition = "n.published_revision_id IS NOT NULL AND n.archived_at IS NULL";

/** All writes are server-only. Public methods explicitly select the published revision. */
export class GardenRepository {
    constructor(private readonly pool: Pool) {}

    private async transaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
        const client = await this.pool.connect();
        try {
            await client.query("BEGIN");
            const result = await run(client);
            await client.query("COMMIT");
            return result;
        } catch (error) {
            await client.query("ROLLBACK");
            if (postgresCode(error) === "23505") throw new GardenError("CONFLICT", "That slug is already reserved");
            throw error;
        } finally { client.release(); }
    }

    private async lockNote(client: PoolClient, id: string, expectedVersion: number, allowArchived = false): Promise<LockedNote> {
        noteIdSchema.parse(id);
        versionSchema.parse(expectedVersion);
        const { rows } = await client.query<LockedNote>(
            "SELECT id, slug, version, draft_revision_id, archived_at FROM garden.notes WHERE id = $1 FOR UPDATE", [id],
        );
        const note = rows[0];
        if (!note) throw new GardenError("NOT_FOUND", "Note not found");
        if (note.version !== expectedVersion) throw new GardenError("CONFLICT", "This note changed; reload before saving");
        if (note.archived_at && !allowArchived) throw new GardenError("ARCHIVED", "Restore the archived note first");
        return note;
    }

    private async editorNote(db: Database, id: string): Promise<EditorNote> {
        const { rows } = await db.query<EditorRow>(`SELECT n.id, n.slug, n.version,
            n.draft_revision_id AS "draftRevisionId", n.published_revision_id AS "publishedRevisionId",
            n.archived_at AS "archivedAt", jsonb_build_object(
                'id', r.id, 'noteId', r.note_id, 'title', r.title, 'slug', r.slug,
                'summary', r.summary, 'body', r.body, 'maturity', r.maturity, 'tags', r.tags, 'createdAt', r.created_at
            ) AS draft FROM garden.notes n JOIN garden.note_revisions r ON r.id = n.draft_revision_id WHERE n.id = $1`, [id]);
        const row = rows[0];
        if (!row) throw new GardenError("NOT_FOUND", "Note not found");
        return { ...row, draft: { ...row.draft, createdAt: new Date(row.draft.createdAt) } };
    }

    private async insertRevision(client: PoolClient, noteId: string, draft: Draft): Promise<string> {
        const { rows } = await client.query<{ id: string }>(`INSERT INTO garden.note_revisions
            (note_id, title, slug, summary, body, maturity, tags) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [noteId, draft.title, draft.slug, draft.summary, draft.body, draft.maturity, draft.tags]);
        return rows[0].id;
    }

    private async writeDraft(client: PoolClient, id: string, draft: Draft): Promise<EditorNote> {
        const revisionId = await this.insertRevision(client, id, draft);
        await client.query(`UPDATE garden.notes SET draft_revision_id = $2, version = version + 1,
            updated_at = clock_timestamp() WHERE id = $1`, [id, revisionId]);
        return this.editorNote(client, id);
    }

    async createNote(input: DraftInput): Promise<EditorNote> {
        const draft = draftSchema.parse(input);
        return this.transaction(async client => {
            const { rows } = await client.query<{ id: string }>("INSERT INTO garden.notes(slug) VALUES ($1) RETURNING id", [draft.slug]);
            const id = rows[0].id;
            await client.query("INSERT INTO garden.note_slugs(slug, note_id) VALUES ($1, $2)", [draft.slug, id]);
            return this.writeDraft(client, id, draft);
        });
    }

    async getEditorNote(id: string): Promise<EditorNote> {
        return this.editorNote(this.pool, noteIdSchema.parse(id));
    }

    async listEditorNotes(options: { limit?: number; offset?: number; includeArchived?: boolean } = {}): Promise<EditorNote[]> {
        const { limit, offset } = listSchema.parse({ limit: options.limit, offset: options.offset });
        const { rows } = await this.pool.query<{ id: string }>(`SELECT id FROM garden.notes
            WHERE ($1::boolean OR archived_at IS NULL) ORDER BY updated_at DESC, id DESC LIMIT $2 OFFSET $3`,
        [options.includeArchived === true, limit, offset]);
        return Promise.all(rows.map(row => this.editorNote(this.pool, row.id)));
    }

    async saveDraft(id: string, input: DraftInput, expectedVersion: number): Promise<EditorNote> {
        const draft = draftSchema.parse(input);
        return this.transaction(async client => {
            await this.lockNote(client, id, expectedVersion);
            return this.writeDraft(client, id, draft);
        });
    }

    async listRevisions(id: string, options: { limit?: number; offset?: number } = {}): Promise<Revision[]> {
        noteIdSchema.parse(id);
        const { limit, offset } = listSchema.parse(options);
        const { rows } = await this.pool.query<Revision>(`SELECT ${revisionColumns} FROM garden.note_revisions
            WHERE note_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`, [id, limit, offset]);
        return rows;
    }

    async restoreRevision(id: string, revisionId: string, expectedVersion: number): Promise<EditorNote> {
        noteIdSchema.parse(revisionId);
        return this.transaction(async client => {
            await this.lockNote(client, id, expectedVersion);
            const { rows } = await client.query<Revision>(`SELECT ${revisionColumns} FROM garden.note_revisions
                WHERE id = $1 AND note_id = $2`, [revisionId, id]);
            if (!rows[0]) throw new GardenError("NOT_FOUND", "Revision not found");
            const { title, slug, summary, body, maturity, tags } = rows[0];
            return this.writeDraft(client, id, { title, slug, summary, body, maturity, tags });
        });
    }

    async publishNote(id: string, expectedVersion: number): Promise<EditorNote> {
        return this.transaction(async client => {
            const note = await this.lockNote(client, id, expectedVersion);
            const { draft } = await this.editorNote(client, id);
            await client.query("INSERT INTO garden.note_slugs(slug, note_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [draft.slug, id]);
            const reserved = await client.query<{ note_id: string }>("SELECT note_id FROM garden.note_slugs WHERE slug = $1", [draft.slug]);
            if (reserved.rows[0].note_id !== id) throw new GardenError("CONFLICT", "That slug is already reserved");

            await client.query("DELETE FROM garden.note_tags WHERE note_id = $1", [id]);
            await client.query("DELETE FROM garden.note_links WHERE source_note_id = $1", [id]);
            if (draft.tags.length) {
                await client.query("INSERT INTO garden.tags(slug) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING", [draft.tags]);
                await client.query("INSERT INTO garden.note_tags(note_id, tag_slug) SELECT $1, unnest($2::text[])", [id, draft.tags]);
            }
            const links = extractGardenLinks(draft.body);
            if (links.length) await client.query("INSERT INTO garden.note_links(source_note_id, target_slug) SELECT $1, unnest($2::text[])", [id, links]);
            await client.query(`UPDATE garden.notes SET slug = $2, published_revision_id = $3,
                first_published_at = coalesce(first_published_at, clock_timestamp()), last_published_at = clock_timestamp(),
                updated_at = clock_timestamp(), version = version + 1 WHERE id = $1`, [id, draft.slug, note.draft_revision_id]);
            return this.editorNote(client, id);
        });
    }

    async unpublishNote(id: string, expectedVersion: number): Promise<EditorNote> {
        return this.transaction(async client => {
            await this.lockNote(client, id, expectedVersion);
            await client.query("DELETE FROM garden.note_links WHERE source_note_id = $1", [id]);
            await client.query("DELETE FROM garden.note_tags WHERE note_id = $1", [id]);
            await client.query(`UPDATE garden.notes SET published_revision_id = NULL,
                updated_at = clock_timestamp(), version = version + 1 WHERE id = $1`, [id]);
            return this.editorNote(client, id);
        });
    }

    async archiveNote(id: string, expectedVersion: number): Promise<EditorNote> {
        return this.setArchived(id, expectedVersion, true);
    }

    async restoreNote(id: string, expectedVersion: number): Promise<EditorNote> {
        return this.setArchived(id, expectedVersion, false);
    }

    private async setArchived(id: string, expectedVersion: number, archived: boolean): Promise<EditorNote> {
        return this.transaction(async client => {
            await this.lockNote(client, id, expectedVersion, true);
            await client.query(`UPDATE garden.notes SET archived_at = CASE WHEN $2 THEN clock_timestamp() ELSE NULL END,
                updated_at = clock_timestamp(), version = version + 1 WHERE id = $1`, [id, archived]);
            return this.editorNote(client, id);
        });
    }

    async listPublishedNotes(input: ListInput = {}): Promise<{ items: PublicNoteSummary[]; nextOffset: number | null }> {
        const { q, tag, maturity, limit, offset } = listSchema.parse(input);
        const { rows } = await this.pool.query<PublicNoteSummary>(`SELECT ${publicColumns}
            FROM garden.notes n JOIN garden.note_revisions r ON r.id = n.published_revision_id
            WHERE ${publicCondition}
            AND ($1 = '' OR r.search_document @@ websearch_to_tsquery('english', $1))
            AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM garden.note_tags nt WHERE nt.note_id = n.id AND nt.tag_slug = $2))
            AND ($3::text IS NULL OR r.maturity = $3)
            ORDER BY CASE WHEN $1 = '' THEN 0 ELSE ts_rank_cd(r.search_document, websearch_to_tsquery('english', $1)) END DESC,
                n.last_published_at DESC, n.id DESC LIMIT $4 OFFSET $5`, [q, tag ?? null, maturity ?? null, limit + 1, offset]);
        return { items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
    }

    async getPublishedNote(slug: string): Promise<{ note: PublicNote; redirect: boolean } | null> {
        slugSchema.parse(slug);
        const { rows } = await this.pool.query<PublicNote>(`SELECT ${publicColumns}, r.body
            FROM garden.note_slugs s JOIN garden.notes n ON n.id = s.note_id
            JOIN garden.note_revisions r ON r.id = n.published_revision_id WHERE s.slug = $1 AND ${publicCondition}`, [slug]);
        return rows[0] ? { note: rows[0], redirect: rows[0].slug !== slug } : null;
    }

    async getBacklinks(slug: string): Promise<PublicNoteSummary[]> {
        slugSchema.parse(slug);
        const { rows } = await this.pool.query<PublicNoteSummary>(`SELECT DISTINCT ${publicColumns}
            FROM garden.note_links l JOIN garden.note_slugs destination ON destination.slug = l.target_slug
            JOIN garden.notes target ON target.id = destination.note_id
            JOIN garden.notes n ON n.id = l.source_note_id
            JOIN garden.note_revisions r ON r.id = n.published_revision_id
            WHERE target.id = (SELECT note_id FROM garden.note_slugs WHERE slug = $1)
            AND target.published_revision_id IS NOT NULL AND target.archived_at IS NULL
            AND n.id <> target.id AND ${publicCondition}
            ORDER BY "updatedAt" DESC, n.id`, [slug]);
        return rows;
    }

    async getOutgoingLinks(slug: string): Promise<{ slug: string; resolvedSlug: string | null }[]> {
        slugSchema.parse(slug);
        const { rows } = await this.pool.query<{ slug: string; resolvedSlug: string | null }>(`SELECT l.target_slug AS slug,
            CASE WHEN target.published_revision_id IS NOT NULL AND target.archived_at IS NULL THEN target.slug ELSE NULL END AS "resolvedSlug"
            FROM garden.note_links l JOIN garden.notes n ON n.id = l.source_note_id
            LEFT JOIN garden.note_slugs destination ON destination.slug = l.target_slug
            LEFT JOIN garden.notes target ON target.id = destination.note_id
            WHERE n.id = (SELECT note_id FROM garden.note_slugs WHERE slug = $1) AND ${publicCondition} ORDER BY l.target_slug`, [slug]);
        return rows;
    }

    async listPublishedTags(): Promise<{ slug: string; count: number }[]> {
        const { rows } = await this.pool.query<{ slug: string; count: number }>(`SELECT nt.tag_slug AS slug, count(*)::int AS count
            FROM garden.note_tags nt JOIN garden.notes n ON n.id = nt.note_id
            WHERE ${publicCondition} GROUP BY nt.tag_slug ORDER BY nt.tag_slug`);
        return rows;
    }
}
