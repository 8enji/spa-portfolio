import { getContent } from "@/lib/content/server";
import { contentHttpError, contentJson } from "@/lib/content/http";
import { entryKindSchema, slugSchema } from "@/lib/content/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_request: Request, context: { params: Promise<{ kind: string; slug: string }> }): Promise<Response> {
    try {
        const params = await context.params;
        const kind = entryKindSchema.parse(params.kind);
        const slug = slugSchema.parse(params.slug);
        const content = getContent();
        const result = await content.getPublishedEntry(kind, slug);
        if (!result) return contentJson({ error: "Content not found" }, 404);
        if (result.redirect) return new Response(null, { status: 308, headers: {
            Location: `/api/content/entries/${kind}/${result.entry.slug}`, "Cache-Control": "no-store",
        } });
        const [backlinks, links] = await Promise.all([content.getBacklinks(kind, slug), content.getOutgoingLinks(kind, slug)]);
        return contentJson({ entry: result.entry, backlinks, links });
    } catch (error) { return contentHttpError(error); }
}
