# Garden database

The garden stores Markdown and metadata in standard Postgres. It uses `pg` over TCP, so the same schema and repository work with Neon on Vercel and Postgres on a NAS. No database connection is opened during `next build`.

## Setup

Use Node 24 and run `npm ci`. Copy `.env.example` to `.env.local` and replace the placeholders. Environment files are ignored by Git.

For Neon:

- Create a free project and an application database.
- Set `DATABASE_URL` to its pooled connection string (hostname includes `-pooler`). Keep the TLS parameters supplied by Neon; never disable certificate verification.
- Set `DATABASE_URL_UNPOOLED` to the direct connection string for the same database.
- Configure `DATABASE_URL` as a server-side environment variable in Vercel, separately for the intended production and preview databases. Never use a `NEXT_PUBLIC_` prefix.
- Run `npm run db:migrate` against each database before deploying code that requires the schema. Run migrations explicitly rather than on every request or build.

For local Postgres:

```sh
cp .env.example .env.local
# Replace the example password in both URLs and POSTGRES_PASSWORD.
docker compose --env-file .env.local -f compose.db.yml up -d
npm run db:migrate
npm run dev
```

The local service binds to loopback and persists its data in the `garden_postgres` Docker volume. Stopping it with `docker compose --env-file .env.local -f compose.db.yml down` preserves the data.

Migrations live in `db/migrations`. They run atomically under a transaction-level advisory lock. Applied files are recorded with SHA-256 checksums; editing or removing an applied migration fails. Add a new numbered migration instead. The migration account owns the garden schema. `PUBLIC` receives no access to garden tables or functions.

## Data model

| Table | Responsibility |
| --- | --- |
| `garden.notes` | Stable identity, canonical URL, optimistic version, draft/published pointers, publication dates, recoverable archive state |
| `garden.note_revisions` | Immutable snapshots of title, desired slug, summary, Markdown body, maturity, and tags; indexed full-text search document |
| `garden.note_slugs` | Shared namespace for current and previous URLs; old URLs remain reserved to their original note |
| `garden.note_links` | Outgoing links from the current published revision, including unresolved destinations |
| `garden.tags` / `garden.note_tags` | Topics and the current published note-to-topic relationships |
| `garden.schema_migrations` | Applied migration history and checksums |

Maturity (`seedling`, `budding`, `evergreen`) is independent of publication. A published seedling is valid. Saving a draft does not change its public title, body, slug, tags, search result, or "last tended" date. `first_published_at` stays stable; `last_published_at` changes on publish. Archiving is recoverable and hides the note; restoring an archived, previously published note makes that published revision visible again. Unpublishing clears the published pointer while preserving drafts and history.

Image bytes belong in object storage, not these tables. Markdown can reference their URLs. Upload handling and the garden/editor UI are separate features.

## Server-only repository

Import `getGarden` from `@/lib/garden/server` in Server Components, server actions, or route handlers. The pool and repository are protected by `server-only`. The pool is lazy, reused across requests, bounded to four connections, and attached to Vercel's connection lifecycle when running there.

```ts
const garden = getGarden();
const draft = await garden.createNote({
    title: "Learning in public",
    slug: "learning-in-public",
    body: "See [evergreen notes](/garden/evergreen-notes).",
    maturity: "seedling",
    tags: ["learning", "writing"],
});
const published = await garden.publishNote(draft.id, draft.version);
const edited = await garden.saveDraft(published.id, {
    title: "Learning in public",
    slug: "learning-in-public",
    body: "An unpublished revision.",
}, published.version);
// Readers still see the original until this succeeds:
await garden.publishNote(edited.id, edited.version);
```

Editor methods:

- `createNote`, `getEditorNote`, `listEditorNotes`
- `saveDraft`, `listRevisions`, `restoreRevision`
- `publishNote`, `unpublishNote`, `archiveNote`, `restoreNote`

Every change to an existing note requires the caller's `expectedVersion`. The repository locks the note and rejects stale edits with `GardenError("CONFLICT")`. `restoreRevision` copies an earlier snapshot into a new draft; it never edits history or publishes implicitly. Cross-note revision pointers are rejected by composite foreign keys. No hard-delete method is exposed.

Publishing reserves the URL, replaces tags and outgoing links, updates the revision pointer, and advances publication metadata in one transaction. A conflict or failure rolls everything back. Renaming back to one of the note's historical URLs is allowed; another note cannot reuse it.

Public methods:

- `listPublishedNotes({ q?, tag?, maturity?, limit?, offset? })` returns summaries and `nextOffset`.
- `getPublishedNote(slug)` returns a published note and whether the requested URL is an alias, or `null`.
- `getBacklinks(slug)`, `getOutgoingLinks(slug)`, `listPublishedTags()` expose published relationships only.

Postgres full-text search weights titles above summaries and body text, and all query values are parameterized. Default pagination is 20 notes, with a maximum of 100. Backlinks resolve through the slug registry, so they survive renames and start working when a previously unresolved target is published. Markdown links of the form `[label](/garden/note-slug)` count, including reference-style links and optional fragments/query strings. External links, images, code examples, and untrusted HTML do not create backlinks.

## Public HTTP API

| Endpoint | Behavior |
| --- | --- |
| `GET /api/garden/notes` | Published summaries; accepts `q`, `tag`, `maturity`, `limit`, `offset` |
| `GET /api/garden/notes/[slug]` | Published Markdown and metadata, backlinks, outgoing links; aliases return 308 to the canonical API URL |
| `GET /api/garden/tags` | Published tags with note counts |

These routes are dynamic and return `Cache-Control: no-store`. The next request after a successful publish reads the new database state; no rebuild is required. Hidden and nonexistent notes both return 404. Invalid requests return 400. Database failures return a generic 503 without exposing connection information. Database errors are logged by code only.

There are deliberately no public write endpoints. Editor methods access drafts and must only be called after owner authentication when the editor is built. Database credentials stay on the server. Do not call the repository through an unauthenticated server action.

## End-to-end tests with mock content

```sh
npm run typecheck
npm run test:db
```

`test:db` builds the production app and starts an isolated Postgres 17 container on a random loopback port. It applies migrations, starts one production Next.js server, creates mock notes through the repository, and reads them through the real HTTP endpoints. The test container and fixtures are cleaned up afterwards. It does not seed the portfolio's application database.

To test Neon, provide `TEST_DATABASE_URL` for a separate database whose name ends in `_test` or `_e2e` (for example, `garden_e2e`). Use its direct connection URL. Optionally set `TEST_DATABASE_URL_POOLED` to the pooled URL for that same test database: migrations use the direct connection, while repository writes and the production HTTP server exercise Neon pooling. The test runner refuses the application's configured databases (including pooled/unpooled URL variants) and only removes its own mock notes/tags; schema migrations remain applied. The test database account must own the schema because the suite also tests database constraints and transaction failure with a temporary trigger. Do not reuse this database for real content.

The suite covers:

- Live HTTP publication and draft isolation without restarting or rebuilding the app
- Aliases, repeated renames, slug reservation, late-resolving links, and backlink replacement
- Unpublishing, archiving/restoring, and filtering hidden data from search and topic counts
- Racing saves, stale publish rejection, and atomic rollback after an injected database failure
- Immutable/restorable revisions and cross-note foreign-key enforcement
- Full-text ranking, tags, maturity filters, pagination, invalid inputs, SQL-like search text, and HTTP write rejection
- Markdown link parsing, concurrent migrations, idempotency, and checksum drift detection

The GitHub Actions workflow runs the same suite against a Postgres service on pull requests and pushes to `master`.

## Moving to the NAS

Keep schema changes in migrations and use standard Postgres backup/restore tools. You can move the Next.js server first while leaving Neon hosted. To migrate data later, stop writes, take a direct-connection `pg_dump`, restore it into the NAS's Postgres database, verify it, and switch the app's `DATABASE_URL`. Keep the database on the private container network, with a durable data volume and scheduled backups. The repository and schema need no provider-specific changes. Store object-storage data and credentials separately from the database backup.
