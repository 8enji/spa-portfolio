import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { visit } from "unist-util-visit";
import type { Definition, Link, LinkReference } from "mdast";
import { slugSchema } from "./validation";

const parser = unified().use(remarkParse).use(remarkGfm);

/** Only explicit root-relative garden links count; code and external links do not. */
export function extractGardenLinks(body: string): string[] {
    const tree = parser.parse(body);
    const definitions = new Map<string, string>();
    visit(tree, "definition", (node: Definition) => {
        const key = node.identifier.toLowerCase();
        if (!definitions.has(key)) definitions.set(key, node.url);
    });
    const targets = new Set<string>();
    const collect = (url: string | undefined) => {
        if (!url) return;
        const match = /^\/garden\/([^/?#]+)\/?(?:[?#].*)?$/.exec(url);
        if (!match) return;
        try {
            const result = slugSchema.safeParse(decodeURIComponent(match[1]));
            if (result.success) targets.add(result.data);
        } catch { /* A malformed percent escape is not a garden link. */ }
    };
    visit(tree, "link", (node: Link) => collect(node.url));
    visit(tree, "linkReference", (node: LinkReference) => collect(definitions.get(node.identifier.toLowerCase())));
    return [...targets].sort();
}
