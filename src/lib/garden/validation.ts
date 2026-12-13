import { z } from "zod";
import type { PublicEntrySummary } from "../content/validation";
import { draftFields, listFields, maturitySchema } from "../content/validation";

export { slugSchema, maturitySchema, entryIdSchema as noteIdSchema, versionSchema } from "../content/validation";

export const draftSchema = z.object({
    ...draftFields,
    maturity: maturitySchema.default("seedling"),
}).strict();

export const listSchema = z.object(listFields).strict();

export type DraftInput = z.input<typeof draftSchema>;
export type Draft = z.output<typeof draftSchema>;
export type ListInput = z.input<typeof listSchema>;

export type PublicNoteSummary = Extract<PublicEntrySummary, { kind: "garden_note" }> & {
    maturity: Draft["maturity"];
};

export interface PublicNote extends PublicNoteSummary { body: string }
export interface Revision extends Draft { id: string; noteId: string; createdAt: Date }
export interface EditorNote {
    id: string;
    slug: string;
    version: number;
    draftRevisionId: string;
    publishedRevisionId: string | null;
    archivedAt: Date | null;
    draft: Revision;
}
