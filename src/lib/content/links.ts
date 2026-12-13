import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { visit } from "unist-util-visit";
import type { Definition, Link, LinkReference } from "mdast";
import { slugSchema, type EntryKind } from "./validation";
import { contentPaths, entryPath } from "./paths";

const parser = unified().use(remarkParse).use(remarkGfm);

/** Parse Markdown instead of matching code examples, images, or raw HTML. */
export function extractContentLinks(body: string): { kind: EntryKind; slug: string; path: string }[] {
    const tree = parser.parse(body);
    const definitions = new Map<string, string>();
    visit(tree, "definition", (node: Definition) => {
        const key = node.identifier.toLowerCase();
        if (!definitions.has(key)) definitions.set(key, node.url);
    });
    const targets = new Map<string, { kind: EntryKind; slug: string; path: string }>();
    const collect = (url: string | undefined) => {
        if (!url) return;
        for (const kind of Object.keys(contentPaths) as EntryKind[]) {
            if (!url.startsWith(contentPaths[kind])) continue;
            const match = /^([^/?#]+)\/?(?:[?#].*)?$/.exec(url.slice(contentPaths[kind].length));
            if (!match) continue;
            try {
                const result = slugSchema.safeParse(decodeURIComponent(match[1]));
                if (result.success) targets.set(`${kind}:${result.data}`, { kind, slug: result.data, path: entryPath(kind, result.data) });
            } catch { /* Invalid escapes are not content links. */ }
        }
    };
    visit(tree, "link", (node: Link) => collect(node.url));
    visit(tree, "linkReference", (node: LinkReference) => collect(definitions.get(node.identifier.toLowerCase())));
    return [...targets.values()].sort((a, b) => a.path.localeCompare(b.path));
}
