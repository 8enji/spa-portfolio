import { getGarden } from "@/lib/garden/server";
import { gardenHttpError, gardenJson } from "@/lib/garden/http";
import { slugSchema } from "@/lib/garden/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ slug: string }> }): Promise<Response> {
    try {
        const slug = slugSchema.parse((await context.params).slug);
        const garden = getGarden();
        const result = await garden.getPublishedNote(slug);
        if (!result) return gardenJson({ error: "Note not found" }, 404);
        if (result.redirect) {
            return new Response(null, { status: 308, headers: {
                Location: `/api/garden/notes/${result.note.slug}`, "Cache-Control": "no-store",
            } });
        }
        const [backlinks, links] = await Promise.all([garden.getBacklinks(slug), garden.getOutgoingLinks(slug)]);
        return gardenJson({ note: result.note, backlinks, links });
    } catch (error) { return gardenHttpError(error); }
}
