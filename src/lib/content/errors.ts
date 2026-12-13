export class ContentError extends Error {
    constructor(public readonly code: "NOT_FOUND" | "CONFLICT" | "ARCHIVED", message: string) {
        super(message);
        this.name = "ContentError";
    }
}

export function postgresCode(error: unknown): string | undefined {
    return typeof error === "object" && error !== null && "code" in error
        ? String(error.code) : undefined;
}
