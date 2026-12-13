import { getGarden } from "@/lib/garden/server";
import { gardenHttpError, gardenJson } from "@/lib/garden/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
    try { return gardenJson({ items: await getGarden().listPublishedTags() }); }
    catch (error) { return gardenHttpError(error); }
}
