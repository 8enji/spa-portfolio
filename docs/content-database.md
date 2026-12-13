# Shared content database

Garden notes, blog posts, and music reviews use one Postgres publishing layer. Content and validated metadata are stored in immutable revisions. Saving edits never changes the published revision. The `pg` driver, SQL migrations, and repository work on both Neon/Vercel and self-hosted Postgres/Next.js; no database connection is opened during `next build`.

## Setup

Use Node 24 and run `npm ci`. Copy `.env.example` to `.env.local` and replace the placeholders. Environment files are ignored by Git.

For Neon, set `DATABASE_URL` to the pooled connection string and `DATABASE_URL_UNPOOLED` to its direct connection string. Preserve certificate verification; `sslmode=verify-full` explicitly verifies the server's identity. Configure a server-side `DATABASE_URL` secret in Vercel, using separate application and preview databases. Run `npm run db:migrate` against each database before deploying code that needs the new schema. Migrations run explicitly, not during requests or builds.

The versioned `vercel.json` selects the Next.js framework and `.next` build output for each deployment, overriding older project presets that would treat the app as static files. It leaves the project's Git linkage and global settings unchanged. After deploying, verify that Vercel emitted server functions and that both a content page and `/api/content/entries` respond; a successful build alone does not prove the dynamic routes were deployed. The NAS's `next build` / `next start` workflow does not use this Vercel configuration.

For local Postgres:

```sh
cp .env.example .env.local
# Replace the example password in both URLs and POSTGRES_PASSWORD.
docker compose --env-file .env.local -f compose.db.yml up -d
npm run db:migrate
npm run dev
```

The local service binds to loopback and persists data in the `garden_postgres` volume. Stopping it with `docker compose --env-file .env.local -f compose.db.yml down` preserves data. Existing database/volume names can stay unchanged when adopting the shared layer.

## Data model and migration

| Table | Responsibility |
| --- | --- |
| `content.entries` | Stable identity and kind, canonical slug, optimistic version, draft/published pointers, dates, recoverable archive state |
| `content.revisions` | Immutable title, desired slug, summary, Markdown body, typed JSONB metadata, tags, full-text search document |
| `content.slugs` | Current and historical slugs, reserved within each content kind |
| `content.links` | Published outgoing links, with destination kind and slug; unresolved links are retained |
| `content.tags` / `content.entry_tags` | Shared topics and published content-to-topic relationships |
| `content.publication_state` | Transactional generation fence for published-read caches across processes |
| `garden.schema_migrations` | Original private migration ledger, retained to preserve applied checksums and locking compatibility |

`001_garden.sql` is unchanged. `002_shared_content.sql` moves the existing tables, backfills every note as `garden_note`, moves maturity into revision metadata, and preserves IDs, revision pointers, timestamps, tags, links, and old URLs. Cross-entry revision pointers remain blocked by composite foreign keys. The migration runner applies files atomically under an advisory lock and detects edited or missing applied migrations by checksum.

An entry's kind is stable. Both the repository and database reject changing it. A note and a post can share the same slug because `(kind, slug)` identifies a URL. Historical URLs stay reserved to the same entry within that kind. Image bytes belong in object storage; revision metadata only stores their URLs.

## Content types

| Kind | Public path | Revision metadata |
| --- | --- | --- |
| `garden_note` | `/garden/[slug]` | `maturity`: seedling (default), budding, or evergreen |
| `blog_post` | `/blog/[slug]` | Optional `coverImage` and `series` |
| `music_review` | `/reviews/music/[slug]` | Required `artist` and `album`; optional `rating` (0–10), `artwork`, and `listeningLinks` (`{ label, url }[]`, up to 10) |

Inputs are discriminated TypeScript/Zod unions. Each kind accepts its own fields and rejects unknown metadata. Database constraints also enforce metadata shapes, required fields, and rating bounds. Image URLs accept HTTP(S) or a root-relative path; listening links require HTTP(S).

All metadata is versioned alongside the body: rating, artist, artwork, cover image, and series changes stay private until published. Maturity is independent of publication; a seedling can be public. The original publication date stays stable, while the public update date changes only on publish.

## Server-only repository

Import `getContent` from `@/lib/content/server` inside server code. The shared pool is lazy, bounded to four connections, reused across requests, and attached to Vercel's connection lifecycle there. Credentials and write methods are protected by `server-only`.

```ts
const content = getContent();
const review = await content.createEntry({
    kind: "music_review",
    slug: "a-favorite-album",
    title: "A favorite album",
    body: "See my [listening notes](/garden/listening-notes).",
    metadata: { artist: "Example Artist", album: "Example Album", rating: 8.5 },
    tags: ["music"],
});
const published = await content.publishEntry(review.id, review.version);
// Later edits use saveDraft(id, completeDraftInput, expectedVersion).
// restoreRevision copies an old snapshot into a new draft without publishing it.
```

Editor methods are `createEntry`, `getEditorEntry`, `listEditorEntries({ kind?, limit?, offset?, includeArchived? })`, `saveDraft`, `listRevisions`, `restoreRevision`, `publishEntry`, `unpublishEntry`, `archiveEntry`, and `restoreEntry`. Every mutation of an existing entry requires its current `expectedVersion`; stale/racing writes fail with `ContentError("CONFLICT")`.

Publishing reserves the URL, replaces tags and outgoing links, switches the published pointer, and updates dates in one transaction. Any failure rolls everything back. Unpublishing preserves drafts/history but hides the entry. Archiving is recoverable; restoring an archived published entry makes its published revision visible again. No hard-delete method is exposed.

Public methods are `listPublishedEntries({ kind?, q?, tag?, maturity?, limit?, offset? })`, `getPublishedEntry(kind, slug)`, `getBacklinks(kind, slug)`, `getOutgoingLinks(kind, slug)`, and `listPublishedTags(kind?)`. Summaries include `kind`, typed `metadata`, and canonical `path`. Search weights titles above summaries, artists, albums, and series, then body text. Pagination defaults to 20 and allows up to 100. Maturity filtering applies only to garden notes.

Links use the three public paths above. Markdown reference links and fragments/query strings are supported; external URLs, images, HTML, and code examples do not create backlinks. Relationships carry both destination kind and slug, so identical slugs in different sections never collide. Backlinks resolve aliases and begin working when a previously unresolved target is published. Outgoing links include `kind`, `slug`, `path`, `resolvedSlug`, and `resolvedPath`; hidden/missing targets resolve to `null`.

## HTTP API and garden compatibility

| Endpoint | Behavior |
| --- | --- |
| `GET /api/content/entries` | Published summaries; filters: `kind`, `q`, `tag`, `maturity`, `limit`, `offset` |
| `GET /api/content/entries/[kind]/[slug]` | `{ entry, backlinks, links }`; aliases redirect with 308 to the canonical API URL |
| `GET /api/content/tags?kind=blog_post` | Published topic counts, optionally scoped to a kind |

`getGarden()` / `GardenRepository` remain compatibility adapters using the same repository and pool. Existing note methods and `/api/garden/notes`, `/api/garden/notes/[slug]`, `/api/garden/tags` remain note-scoped, preserving the `note` response field and top-level `maturity`. Public responses gain additive kind/path/metadata information; backlinks may now contain posts or reviews. Garden editor methods reject IDs belonging to other content kinds.

All public endpoints render at request time and return `Cache-Control: no-store`. The next request after a successful publish reads the new revision without a rebuild. Draft/archived/missing entries return 404, invalid requests return 400, and database failures return a generic 503. Error logs contain codes rather than credentials. There are no public write endpoints: the future editor must authenticate the owner before calling server-only write methods.

## Published reads and public pages

The public indices `/garden`, `/blog`, and `/reviews/music` and their detail pages are dynamic Server Components. They call `getPublishedContent()` directly, sharing the published reader with the APIs; no internal HTTP request is needed. Metadata and detail rendering share one request-scoped React read. The homepage adds static section links and does not read the content database. Plain links use network navigation instead of prefetching content. Markdown uses `react-markdown` and GFM with raw HTML disabled and its safe URL transformation retained; code and tables scroll within the page, and images are responsive and lazy-loaded. Markdown images currently use natural dimensions; an authoring image-metadata pipeline can supply dimensions later.

`003_publication_cache.sql` adds a singleton bigint generation. Publish, unpublish, archive, and restore increment it inside the existing content transaction; the new generation becomes visible with the commit. Draft saves and draft history restoration leave it unchanged. The repository and `getContent()` remain compatible and uncached; `getPublishedContent()` exposes cached published lists, topics, aggregate indices, and aggregate detail/graph results. Writers from a CLI or another server process need no Next.js action context or invalidation webhook.

Each public read checks the database generation before using an in-memory result. Cache keys include that generation and normalized validated arguments. A miss checks the generation again after its complete load, retrying up to three times rather than retaining mixed publication data. A later generation evicts older results, including cached 404s, so renames, aliases, tags, search, and links to other entries refresh together. One reader belongs to one database/pool. Each instance retains at most 128 results and approximately 8 MiB of serialized values for 15 minutes, with at most 16 pending distinct loads; concurrent identical misses share a load. Callers receive cloned values. Oversized results are returned without retention. Failures are never cached, and a failed/missing database fence fails closed instead of serving stale unpublished content.

**One database roundtrip remains on every warm read.** This does not avoid Neon waking up, cold server instances, or database network latency. A warm aggregate detail executes one generation query and zero entry/backlink/outgoing queries, compared with the previous three content queries in two roundtrip waves. A cold detail now executes two generation queries plus those three content queries in four waves; caching therefore adds work on misses. Simple lists previously used one query, so this change makes no claim of faster list responses without measurements. Hit rate and deployment instance reuse determine the practical benefit. No shared cache service is required on Vercel or a NAS; a cold instance starts with an empty cache while the database fence preserves cross-instance freshness.

Freshness applies to network requests whose generation lookup follows the commit. An already running request may finish with its earlier snapshot; an already rendered page or browser history entry needs refresh to show edits. HTTP and rendered-route caching remain disabled so they cannot bypass this fence.

### Direct SQL writes

Any SQL write outside the repository that changes public content must increment the fence **in the same transaction**, including deletions and changes to aliases, links, or entry tags. There are no automatic invalidation triggers. For example:

```sql
BEGIN;
DELETE FROM content.entries WHERE id = '00000000-0000-0000-0000-000000000000';
UPDATE content.publication_state SET generation = generation + 1 WHERE id = true;
COMMIT;
```

Verify that the state update affects one row and roll back if it does not. Never reset the generation while an application instance is running. Database migrations must run before deploying this version; a missing state row/table is treated as unavailable. Writes that bypass this contract can leave a cached result visible until its retention expires.

## Tests with mock content

Run `npm run typecheck` and `npm run test:db`. Without `TEST_DATABASE_URL`, the runner creates and removes a disposable Postgres 17 container on a random loopback port. With `TEST_DATABASE_URL`, it uses a dedicated database ending in `_test` or `_e2e`. Optional `TEST_DATABASE_URL_POOLED` must target that same database: migrations use the direct connection while repository/HTTP operations test Neon pooling. The runner rejects application database URLs, including pooled/unpooled variants.

The suite starts one production Next.js server and verifies publication without rebuilds, all three types, metadata draft isolation/restoration, shared search/topics, cross-type links/redirects, namespace collisions, invalid metadata, legacy garden behavior, stale/racing edits, immutability, rollback, and migration integrity. It warms real HTML and API routes before separate-process writes, checks canonical redirects and hidden-page status codes, and exercises safe server-rendered Markdown. Cache tests count warm queries/loaders rather than inferring hits from timing, and cover two readers, negative results, concurrent/racing loads, retention/work bounds, caller mutation, and unavailable state. It also creates a separate disposable database, seeds the original garden schema with published and unpublished revisions, and verifies the migration preserves them. The test account therefore needs schema ownership and permission to create/drop its own temporary upgrade-test database. Test fixtures are removed with a transactional generation bump; no application database is seeded.

GitHub Actions runs the suite against Postgres 17 on pull requests and pushes to `master`.

## Extending and self-hosting

To add another content type, extend the kind and metadata validators, path mapping, and database kind/metadata constraints in a new migration. Shared publishing, history, search, tags, aliases, and links are reused. Keep content-specific fields on revisions so drafts remain isolated.

You can move the Next.js server to the NAS while keeping Neon hosted. To migrate the database later, stop writes, take a direct-connection `pg_dump`, restore it into the NAS's Postgres database, verify it, and switch `DATABASE_URL`. Keep Postgres on the private container network with a durable volume and scheduled backups. Object storage and its credentials move separately.
