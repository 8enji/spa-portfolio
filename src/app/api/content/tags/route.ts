import { z } from "zod";
import { getPublishedContent } from "@/lib/content/server";
import { contentHttpError, contentJson } from "@/lib/content/http";
import { entryKindSchema } from "@/lib/content/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
    try {
        const { kind } = z.object({ kind: entryKindSchema.optional() }).strict().parse(Object.fromEntries(new URL(request.url).searchParams));
        return contentJson({ items: await getPublishedContent().listPublishedTags(kind) });
    } catch (error) { return contentHttpError(error); }
}
