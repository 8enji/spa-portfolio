import { getPublishedContent } from "@/lib/content/server";
import { listSchema } from "@/lib/content/validation";
import { contentHttpError, contentJson } from "@/lib/content/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
    try {
        const query = listSchema.parse(Object.fromEntries(new URL(request.url).searchParams));
        return contentJson(await getPublishedContent().listPublishedEntries(query));
    } catch (error) { return contentHttpError(error); }
}
