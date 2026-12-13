import { getPublishedContent } from "@/lib/content/server";
import { gardenSummary } from "@/lib/garden/repository";
import { listSchema } from "@/lib/garden/validation";
import { gardenHttpError, gardenJson } from "@/lib/garden/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
    try {
        const query = listSchema.parse(Object.fromEntries(new URL(request.url).searchParams));
        const result = await getPublishedContent().listPublishedEntries({ ...query, kind: "garden_note" });
        return gardenJson({ ...result, items: result.items.map(gardenSummary) });
    } catch (error) { return gardenHttpError(error); }
}
