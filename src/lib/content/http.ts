import "server-only";
import { ZodError } from "zod";
import { ContentError, postgresCode } from "./errors";

export function contentJson(data: unknown, status = 200): Response {
    return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

export function contentHttpError(error: unknown): Response {
    if (error instanceof ZodError) return contentJson({ error: "Invalid content request" }, 400);
    if (error instanceof ContentError && error.code === "NOT_FOUND") return contentJson({ error: "Content not found" }, 404);
    console.error("[content] Request failed", { code: postgresCode(error) ?? "DATABASE_UNAVAILABLE" });
    return contentJson({ error: "Content temporarily unavailable" }, 503);
}
