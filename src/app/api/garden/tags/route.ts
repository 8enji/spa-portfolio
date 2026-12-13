import { getPublishedContent } from "@/lib/content/server";
import { gardenHttpError, gardenJson } from "@/lib/garden/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
    try { return gardenJson({ items: await getPublishedContent().listPublishedTags("garden_note") }); }
    catch (error) { return gardenHttpError(error); }
}
