import { getGarden } from "@/lib/garden/server";
import { listSchema } from "@/lib/garden/validation";
import { gardenHttpError, gardenJson } from "@/lib/garden/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
    try {
        const query = listSchema.parse(Object.fromEntries(new URL(request.url).searchParams));
        return gardenJson(await getGarden().listPublishedNotes(query));
    } catch (error) { return gardenHttpError(error); }
}
