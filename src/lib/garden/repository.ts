import "server-only";
import type { Pool } from "pg";
import { ContentRepository } from "../content/repository";
import { ContentError } from "../content/errors";
import type { DraftInput as ContentDraftInput, EditorEntry, PublicEntry, PublicEntrySummary, Revision as ContentRevision } from "../content/validation";
import { draftSchema, listSchema, type DraftInput, type EditorNote, type ListInput, type PublicNote, type PublicNoteSummary, type Revision } from "./validation";

function contentDraft(input: DraftInput): ContentDraftInput {
    const { maturity, ...fields } = draftSchema.parse(input);
    return { ...fields, kind: "garden_note", metadata: { maturity } };
}

function gardenRevision(revision: ContentRevision): Revision {
    if (revision.kind !== "garden_note") throw new ContentError("NOT_FOUND", "Note not found");
    return { id: revision.id, noteId: revision.entryId, title: revision.title, slug: revision.slug,
        summary: revision.summary, body: revision.body, tags: revision.tags,
        maturity: revision.metadata.maturity, createdAt: revision.createdAt };
}

function gardenEditor(entry: EditorEntry): EditorNote {
    if (entry.kind !== "garden_note") throw new ContentError("NOT_FOUND", "Note not found");
    return { id: entry.id, slug: entry.slug, version: entry.version, draftRevisionId: entry.draftRevisionId,
        publishedRevisionId: entry.publishedRevisionId, archivedAt: entry.archivedAt, draft: gardenRevision(entry.draft) };
}

export function gardenSummary(entry: PublicEntrySummary): PublicNoteSummary {
    if (entry.kind !== "garden_note") throw new ContentError("NOT_FOUND", "Note not found");
    return { ...entry, maturity: entry.metadata.maturity };
}

export function gardenNote(entry: PublicEntry): PublicNote {
    return { ...gardenSummary(entry), body: entry.body };
}

/** Compatibility facade: garden callers share the content repository and stay scoped to notes. */
export class GardenRepository {
    private readonly content: ContentRepository;
    constructor(pool: Pool) { this.content = new ContentRepository(pool); }

    private async requireNote(id: string): Promise<void> {
        // Entry kind is immutable, so this check remains valid for the subsequent locked write.
        if ((await this.content.getEditorEntry(id)).kind !== "garden_note") throw new ContentError("NOT_FOUND", "Note not found");
    }

    async createNote(input: DraftInput): Promise<EditorNote> { return gardenEditor(await this.content.createEntry(contentDraft(input))); }
    async getEditorNote(id: string): Promise<EditorNote> { return gardenEditor(await this.content.getEditorEntry(id)); }
    async listEditorNotes(options: { limit?: number; offset?: number; includeArchived?: boolean } = {}): Promise<EditorNote[]> {
        return (await this.content.listEditorEntries({ ...options, kind: "garden_note" })).map(gardenEditor);
    }
    async saveDraft(id: string, input: DraftInput, expectedVersion: number): Promise<EditorNote> {
        const draft = contentDraft(input);
        await this.requireNote(id);
        return gardenEditor(await this.content.saveDraft(id, draft, expectedVersion));
    }
    async listRevisions(id: string, options: { limit?: number; offset?: number } = {}): Promise<Revision[]> {
        await this.requireNote(id);
        return (await this.content.listRevisions(id, options)).map(gardenRevision);
    }
    async restoreRevision(id: string, revisionId: string, expectedVersion: number): Promise<EditorNote> {
        await this.requireNote(id);
        return gardenEditor(await this.content.restoreRevision(id, revisionId, expectedVersion));
    }
    async publishNote(id: string, expectedVersion: number): Promise<EditorNote> {
        await this.requireNote(id);
        return gardenEditor(await this.content.publishEntry(id, expectedVersion));
    }
    async unpublishNote(id: string, expectedVersion: number): Promise<EditorNote> {
        await this.requireNote(id);
        return gardenEditor(await this.content.unpublishEntry(id, expectedVersion));
    }
    async archiveNote(id: string, expectedVersion: number): Promise<EditorNote> {
        await this.requireNote(id);
        return gardenEditor(await this.content.archiveEntry(id, expectedVersion));
    }
    async restoreNote(id: string, expectedVersion: number): Promise<EditorNote> {
        await this.requireNote(id);
        return gardenEditor(await this.content.restoreEntry(id, expectedVersion));
    }
    async listPublishedNotes(input: ListInput = {}): Promise<{ items: PublicNoteSummary[]; nextOffset: number | null }> {
        const result = await this.content.listPublishedEntries({ ...listSchema.parse(input), kind: "garden_note" });
        return { ...result, items: result.items.map(gardenSummary) };
    }
    async getPublishedNote(slug: string): Promise<{ note: PublicNote; redirect: boolean } | null> {
        const result = await this.content.getPublishedEntry("garden_note", slug);
        return result ? { note: gardenNote(result.entry), redirect: result.redirect } : null;
    }
    async getBacklinks(slug: string) {
        return (await this.content.getBacklinks("garden_note", slug)).map(entry => entry.kind === "garden_note" ? gardenSummary(entry) : entry);
    }
    async getOutgoingLinks(slug: string) { return this.content.getOutgoingLinks("garden_note", slug); }
    async listPublishedTags() { return this.content.listPublishedTags("garden_note"); }
}
