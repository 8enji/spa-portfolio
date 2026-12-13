import { getPublishedContent } from "@/lib/content/server";
import { contentHttpError, contentJson } from "@/lib/content/http";
import { entryKindSchema, slugSchema } from "@/lib/content/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_request: Request, context: { params: Promise<{ kind: string; slug: string }> }): Promise<Response> {
    try {
        const params = await context.params;
        const kind = entryKindSchema.parse(params.kind);
        const slug = slugSchema.parse(params.slug);
        const result = await getPublishedContent().getDocument(kind, slug);
        if (!result) return contentJson({ error: "Content not found" }, 404);
        if (result.redirect) return new Response(null, { status: 308, headers: {
            Location: `/api/content/entries/${kind}/${result.entry.slug}`, "Cache-Control": "no-store",
        } });
        return contentJson({ entry: result.entry, backlinks: result.backlinks, links: result.links });
    } catch (error) { return contentHttpError(error); }
}
