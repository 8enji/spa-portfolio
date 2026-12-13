CREATE TABLE garden.notes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) <= 160),
    version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
    draft_revision_id uuid,
    published_revision_id uuid,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    first_published_at timestamptz,
    last_published_at timestamptz,
    archived_at timestamptz
);

CREATE TABLE garden.note_revisions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    note_id uuid NOT NULL REFERENCES garden.notes(id) ON DELETE CASCADE,
    title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
    slug text NOT NULL CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) <= 160),
    summary text NOT NULL DEFAULT '' CHECK (length(summary) <= 1000),
    body text NOT NULL CHECK (octet_length(body) <= 1000000),
    maturity text NOT NULL CHECK (maturity IN ('seedling', 'budding', 'evergreen')),
    tags text[] NOT NULL DEFAULT '{}' CHECK (cardinality(tags) <= 20),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    search_document tsvector GENERATED ALWAYS AS (
        setweight(to_tsvector('english', title), 'A') ||
        setweight(to_tsvector('english', summary), 'B') ||
        setweight(to_tsvector('english', body), 'C')
    ) STORED,
    UNIQUE (note_id, id)
);

-- A pointer can only reference a revision belonging to the same note.
ALTER TABLE garden.notes ADD CONSTRAINT notes_draft_revision_fk
    FOREIGN KEY (id, draft_revision_id) REFERENCES garden.note_revisions(note_id, id)
    DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE garden.notes ADD CONSTRAINT notes_published_revision_fk
    FOREIGN KEY (id, published_revision_id) REFERENCES garden.note_revisions(note_id, id)
    DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION garden.reject_revision_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Note revisions are immutable; save a new draft instead' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER note_revisions_immutable BEFORE UPDATE ON garden.note_revisions
    FOR EACH ROW EXECUTE FUNCTION garden.reject_revision_update();

-- Current and historical slugs share one namespace, preventing redirect hijacking.
CREATE TABLE garden.note_slugs (
    slug text PRIMARY KEY CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) <= 160),
    note_id uuid NOT NULL REFERENCES garden.notes(id) ON DELETE CASCADE
);
CREATE INDEX note_slugs_note_id_idx ON garden.note_slugs(note_id);

CREATE TABLE garden.tags (
    slug text PRIMARY KEY CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) <= 80)
);
CREATE TABLE garden.note_tags (
    note_id uuid NOT NULL REFERENCES garden.notes(id) ON DELETE CASCADE,
    tag_slug text NOT NULL REFERENCES garden.tags(slug),
    PRIMARY KEY (note_id, tag_slug)
);
CREATE INDEX note_tags_tag_slug_idx ON garden.note_tags(tag_slug, note_id);

-- Keep unresolved destinations: they become backlinks when the target is published.
CREATE TABLE garden.note_links (
    source_note_id uuid NOT NULL REFERENCES garden.notes(id) ON DELETE CASCADE,
    target_slug text NOT NULL CHECK (target_slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(target_slug) <= 160),
    PRIMARY KEY (source_note_id, target_slug)
);
CREATE INDEX note_links_target_slug_idx ON garden.note_links(target_slug, source_note_id);
CREATE INDEX note_revisions_note_id_idx ON garden.note_revisions(note_id, created_at DESC, id);
CREATE INDEX note_revisions_search_idx ON garden.note_revisions USING gin(search_document);
CREATE INDEX notes_published_idx ON garden.notes(last_published_at DESC, id DESC)
    WHERE published_revision_id IS NOT NULL AND archived_at IS NULL;

REVOKE ALL ON SCHEMA garden FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA garden FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA garden FROM PUBLIC;
