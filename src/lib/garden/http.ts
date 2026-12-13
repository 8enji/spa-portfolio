import "server-only";
import { ZodError } from "zod";
import { GardenError, postgresCode } from "./errors";

export function gardenJson(data: unknown, status = 200): Response {
    return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

export function gardenHttpError(error: unknown): Response {
    if (error instanceof ZodError) return gardenJson({ error: "Invalid garden request" }, 400);
    if (error instanceof GardenError && error.code === "NOT_FOUND") return gardenJson({ error: "Note not found" }, 404);
    console.error("[garden] Request failed", { code: postgresCode(error) ?? "DATABASE_UNAVAILABLE" });
    return gardenJson({ error: "Garden temporarily unavailable" }, 503);
}
