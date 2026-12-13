import { getPublishedContent } from "@/lib/content/server";
import { gardenNote, gardenSummary } from "@/lib/garden/repository";
import { gardenHttpError, gardenJson } from "@/lib/garden/http";
import { slugSchema } from "@/lib/garden/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ slug: string }> }): Promise<Response> {
    try {
        const slug = slugSchema.parse((await context.params).slug);
        const result = await getPublishedContent().getDocument("garden_note", slug);
        if (!result) return gardenJson({ error: "Note not found" }, 404);
        if (result.redirect) {
            return new Response(null, { status: 308, headers: {
                Location: `/api/garden/notes/${result.entry.slug}`, "Cache-Control": "no-store",
            } });
        }
        const backlinks = result.backlinks.map(entry => entry.kind === "garden_note" ? gardenSummary(entry) : entry);
        return gardenJson({ note: gardenNote(result.entry), backlinks, links: result.links });
    } catch (error) { return gardenHttpError(error); }
}
