import type { EntryKind } from "./validation";

export const contentPaths: Record<EntryKind, string> = {
    garden_note: "/garden/",
    blog_post: "/blog/",
    music_review: "/reviews/music/",
};

export function entryPath(kind: EntryKind, slug: string): string {
    return contentPaths[kind] + slug;
}
