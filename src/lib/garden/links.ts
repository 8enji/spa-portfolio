import { extractContentLinks } from "../content/links";

export function extractGardenLinks(body: string): string[] {
    return extractContentLinks(body).filter(link => link.kind === "garden_note").map(link => link.slug).sort();
}
