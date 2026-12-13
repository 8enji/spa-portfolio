import "server-only";
import { cache, type ReactNode } from "react";
import type { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { getPublishedContent } from "@/lib/content/server";
import { listSchema, slugSchema, type EntryKind, type PublicEntrySummary } from "@/lib/content/validation";

const sections = {
    garden_note: { title: "Garden", path: "/garden", description: "Notes and ideas, growing over time." },
    blog_post: { title: "Blog", path: "/blog", description: "Longer thoughts and things I have learned." },
    music_review: { title: "Music reviews", path: "/reviews/music", description: "Albums, listening notes, and reviews." },
} satisfies Record<EntryKind, { title: string; path: string; description: string }>;
const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });
export type SearchParams = Promise<Record<string, string | string[] | undefined>>;
export type DetailParams = Promise<{ slug: string }>;

function Shell({ children }: { children: ReactNode }) {
    return <div className="page content-page">
        <a className="skip-link" href="#content">Skip to content</a>
        <nav className="content-nav" aria-label="Site">
            <a href="/">Ben Charest</a><a href="/garden">Garden</a><a href="/blog">Blog</a><a href="/reviews/music">Music</a>
        </nav>
        <main id="content" tabIndex={-1}>{children}</main>
    </div>;
}

function EntryList({ entries }: { entries: PublicEntrySummary[] }) {
    return <ul className="content-list">{entries.map(entry => <li key={entry.id}>
        <a className="blog-item" href={entry.path}>
            <time className="blog-date" dateTime={entry.updatedAt.toISOString()}>{dateFormat.format(entry.updatedAt)}</time>
            <span className="blog-title">{entry.title}</span>
        </a>
        {entry.summary && <p className="content-summary">{entry.summary}</p>}
    </li>)}</ul>;
}

export async function ContentIndex({ kind, searchParams }: { kind: EntryKind; searchParams: SearchParams }) {
    const raw = await searchParams;
    const parsed = listSchema.safeParse({ kind, q: raw.q, tag: raw.tag || undefined, maturity: raw.maturity || undefined, offset: raw.offset, limit: raw.limit });
    if (!parsed.success) notFound();
    const query = parsed.data;
    const section = sections[kind];
    const result = await getPublishedContent().getIndex(query);
    const next = new URLSearchParams();
    if (query.q) next.set("q", query.q);
    if (query.tag) next.set("tag", query.tag);
    if (query.maturity) next.set("maturity", query.maturity);
    next.set("limit", String(query.limit));
    if (result.nextOffset !== null) next.set("offset", String(result.nextOffset));
    return <Shell>
        <header className="header"><h1 className="header-name">{section.title}</h1><p className="header-subtitle">{section.description}</p></header>
        <form className="content-filters" action={section.path} method="get">
            <label>Search<input type="search" name="q" defaultValue={query.q} maxLength={200} autoComplete="off" /></label>
            <label>Topic<select name="tag" defaultValue={query.tag ?? ""}>
                <option value="">All topics</option>
                {query.tag && !result.tags.some(tag => tag.slug === query.tag) && <option value={query.tag}>{query.tag}</option>}
                {result.tags.map(tag => <option key={tag.slug} value={tag.slug}>{tag.slug} ({tag.count})</option>)}
            </select></label>
            {kind === "garden_note" && <label>Growth<select name="maturity" defaultValue={query.maturity ?? ""}>
                <option value="">All stages</option><option value="seedling">Seedling</option><option value="budding">Budding</option><option value="evergreen">Evergreen</option>
            </select></label>}
            <button type="submit">Find</button>
        </form>
        {result.items.length ? <EntryList entries={result.items} /> : <p className="content-empty">{query.q || query.tag || query.maturity ? "No published entries match these filters." : "Nothing published here yet."}</p>}
        {result.nextOffset !== null && <a className="content-next" href={`${section.path}?${next}`}>Older entries →</a>}
    </Shell>;
}

// Metadata and page render share one read within a React server render.
const document = cache(async (kind: EntryKind, slug: string) => {
    if (!slugSchema.safeParse(slug).success) notFound();
    const result = await getPublishedContent().getDocument(kind, slug);
    if (!result) notFound();
    return result;
});

export async function contentMetadata(kind: EntryKind, params: DetailParams): Promise<Metadata> {
    const result = await document(kind, (await params).slug);
    return { title: `${result.entry.title} · Ben Charest`, description: result.entry.summary || undefined };
}

export async function ContentDetail({ kind, params }: { kind: EntryKind; params: DetailParams }) {
    const result = await document(kind, (await params).slug);
    const { entry } = result;
    if (result.redirect) permanentRedirect(entry.path);
    return <Shell>
        <article>
            <header className="header">
                <p><a href={sections[kind].path}>← {sections[kind].title}</a></p>
                <h1 className="content-title">{entry.title}</h1>
                <p className="content-meta">Updated <time dateTime={entry.updatedAt.toISOString()}>{dateFormat.format(entry.updatedAt)}</time>
                    {entry.kind === "garden_note" && <> · {entry.metadata.maturity}</>}
                    {entry.kind === "blog_post" && entry.metadata.series && <> · {entry.metadata.series}</>}
                </p>
                {entry.kind === "music_review" && <p className="header-subtitle">{entry.metadata.artist} · {entry.metadata.album}{entry.metadata.rating !== undefined && <> · {entry.metadata.rating}/10</>}</p>}
                {entry.tags.length > 0 && <ul className="content-tags" aria-label="Topics">{entry.tags.map(tag => <li key={tag}><a href={`${sections[kind].path}?tag=${encodeURIComponent(tag)}`}>{tag}</a></li>)}</ul>}
            </header>
            <div className="content-prose"><ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{
                pre: ({ children }) => <pre tabIndex={0}>{children}</pre>,
                img: ({ src, alt, title }) => src ? <img src={src} alt={alt ?? ""} title={title} loading="lazy" decoding="async" /> : null,
                table: ({ children }) => <div className="content-table" role="region" aria-label="Scrollable table" tabIndex={0}><table>{children}</table></div>,
            }}>{entry.body}</ReactMarkdown></div>
            {entry.kind === "music_review" && !!entry.metadata.listeningLinks?.length && <ul className="content-tags" aria-label="Listen">{entry.metadata.listeningLinks.filter(link => /^https?:\/\//i.test(link.url)).map(link => <li key={link.url}><a href={link.url}>{link.label}</a></li>)}</ul>}
        </article>
        {result.backlinks.length > 0 && <section className="content-backlinks" aria-labelledby="backlinks"><h2 id="backlinks">Linked from</h2><EntryList entries={result.backlinks} /></section>}
    </Shell>;
}
