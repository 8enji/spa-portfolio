export class GardenError extends Error {
    constructor(public readonly code: "NOT_FOUND" | "CONFLICT" | "ARCHIVED", message: string) {
        super(message);
        this.name = "GardenError";
    }
}

export function postgresCode(error: unknown): string | undefined {
    return typeof error === "object" && error !== null && "code" in error
        ? String(error.code) : undefined;
}
