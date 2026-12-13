import { z } from "zod";

export const entryKindSchema = z.enum(["garden_note", "blog_post", "music_review"]);
export type EntryKind = z.infer<typeof entryKindSchema>;
export const slugSchema = z.string().max(160).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const maturitySchema = z.enum(["seedling", "budding", "evergreen"]);
export const entryIdSchema = z.uuid();
export const versionSchema = z.number().int().positive().max(2147483646);
const tagSchema = slugSchema.max(80);
const webUrl = z.url({ protocol: /^https?$/ }).max(2048);
const imageUrl = z.string().min(1).max(2048).refine(value =>
    webUrl.safeParse(value).success || (value.startsWith("/") && !value.startsWith("//") && !/[\s\\]/.test(value)),
"Use an HTTP(S) URL or a root-relative image path");

export const gardenMetadataSchema = z.object({ maturity: maturitySchema.default("seedling") }).strict();
export const blogMetadataSchema = z.object({
    coverImage: imageUrl.optional(),
    series: z.string().trim().min(1).max(160).optional(),
}).strict();
export const musicMetadataSchema = z.object({
    artist: z.string().trim().min(1).max(200),
    album: z.string().trim().min(1).max(200),
    rating: z.number().min(0).max(10).optional(),
    artwork: imageUrl.optional(),
    listeningLinks: z.array(z.object({ label: z.string().trim().min(1).max(80), url: webUrl }).strict()).max(10).optional(),
}).strict();
export const draftFields = {
    title: z.string().trim().min(1).max(200),
    slug: slugSchema,
    summary: z.string().trim().max(1000).default(""),
    body: z.string().refine(value => Buffer.byteLength(value, "utf8") <= 1_000_000, "Content exceeds 1 MB"),
    tags: z.array(tagSchema).max(20).default([]).transform(tags => [...new Set(tags)].sort()),
};
export const draftSchema = z.discriminatedUnion("kind", [
    z.object({ ...draftFields, kind: z.literal("garden_note"), metadata: gardenMetadataSchema.default({ maturity: "seedling" }) }).strict(),
    z.object({ ...draftFields, kind: z.literal("blog_post"), metadata: blogMetadataSchema.default({}) }).strict(),
    z.object({ ...draftFields, kind: z.literal("music_review"), metadata: musicMetadataSchema }).strict(),
]);
export const listFields = {
    q: z.string().trim().max(200).default(""),
    tag: tagSchema.optional(),
    maturity: maturitySchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).max(100000).default(0),
};
export const listSchema = z.object({ ...listFields, kind: entryKindSchema.optional() }).strict().refine(value => !value.maturity || !value.kind || value.kind === "garden_note", {
    message: "Maturity only applies to garden notes", path: ["maturity"],
});

export type DraftInput = z.input<typeof draftSchema>;
export type Draft = z.output<typeof draftSchema>;
export type ListInput = z.input<typeof listSchema>;
export type ContentDetails = { [K in EntryKind]: Pick<Extract<Draft, { kind: K }>, "kind" | "metadata"> }[EntryKind];
export type PublicEntrySummary = ContentDetails & {
    id: string;
    slug: string;
    path: string;
    title: string;
    summary: string;
    tags: string[];
    createdAt: Date;
    publishedAt: Date;
    updatedAt: Date;
};
export type PublicEntry = PublicEntrySummary & { body: string };
export type Revision = Draft & { id: string; entryId: string; createdAt: Date };
export interface EditorEntry {
    id: string;
    kind: EntryKind;
    slug: string;
    path: string;
    version: number;
    draftRevisionId: string;
    publishedRevisionId: string | null;
    archivedAt: Date | null;
    draft: Revision;
}
export interface EntryLink { kind: EntryKind; slug: string; path: string; resolvedSlug: string | null; resolvedPath: string | null }
