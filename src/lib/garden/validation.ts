import { z } from "zod";

export const slugSchema = z.string().max(160).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const maturitySchema = z.enum(["seedling", "budding", "evergreen"]);
export const noteIdSchema = z.uuid();
export const versionSchema = z.number().int().positive().max(2147483646);
const tagSchema = slugSchema.max(80);

export const draftSchema = z.object({
    title: z.string().trim().min(1).max(200),
    slug: slugSchema,
    summary: z.string().trim().max(1000).default(""),
    body: z.string().refine(value => Buffer.byteLength(value, "utf8") <= 1_000_000, "Content exceeds 1 MB"),
    maturity: maturitySchema.default("seedling"),
    tags: z.array(tagSchema).max(20).default([]).transform(tags => [...new Set(tags)].sort()),
}).strict();

export const listSchema = z.object({
    q: z.string().trim().max(200).default(""),
    tag: tagSchema.optional(),
    maturity: maturitySchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).max(100000).default(0),
}).strict();

export type DraftInput = z.input<typeof draftSchema>;
export type Draft = z.output<typeof draftSchema>;
export type ListInput = z.input<typeof listSchema>;

export interface PublicNoteSummary {
    id: string;
    slug: string;
    title: string;
    summary: string;
    maturity: Draft["maturity"];
    tags: string[];
    createdAt: Date;
    publishedAt: Date;
    updatedAt: Date;
}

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
