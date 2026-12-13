-- Preserve the applied garden migration and move its data into a shared model.
CREATE SCHEMA content;
ALTER TABLE garden.notes SET SCHEMA content;
ALTER TABLE content.notes RENAME TO entries;
ALTER TABLE garden.note_revisions SET SCHEMA content;
ALTER TABLE content.note_revisions RENAME TO revisions;
ALTER TABLE garden.note_slugs SET SCHEMA content;
ALTER TABLE content.note_slugs RENAME TO slugs;
ALTER TABLE garden.note_links SET SCHEMA content;
ALTER TABLE content.note_links RENAME TO links;
ALTER TABLE garden.tags SET SCHEMA content;
ALTER TABLE garden.note_tags SET SCHEMA content;
ALTER TABLE content.note_tags RENAME TO entry_tags;

ALTER TABLE content.entries ADD COLUMN kind text NOT NULL DEFAULT 'garden_note'
    CHECK (kind IN ('garden_note', 'blog_post', 'music_review'));
ALTER TABLE content.entries DROP CONSTRAINT notes_slug_key;
ALTER TABLE content.entries ADD UNIQUE (kind, slug);
ALTER TABLE content.entries ADD UNIQUE (id, kind);
ALTER TABLE content.entries RENAME CONSTRAINT notes_draft_revision_fk TO entries_draft_revision_fk;
ALTER TABLE content.entries RENAME CONSTRAINT notes_published_revision_fk TO entries_published_revision_fk;

DROP TRIGGER note_revisions_immutable ON content.revisions;
ALTER FUNCTION garden.reject_revision_update() SET SCHEMA content;
ALTER TABLE content.revisions RENAME COLUMN note_id TO entry_id;
ALTER TABLE content.revisions ADD COLUMN kind text NOT NULL DEFAULT 'garden_note';
ALTER TABLE content.revisions ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}';
UPDATE content.revisions SET metadata = jsonb_build_object('maturity', maturity);
ALTER TABLE content.revisions DROP COLUMN maturity;
ALTER TABLE content.revisions DROP CONSTRAINT note_revisions_note_id_fkey;
ALTER TABLE content.revisions ADD CONSTRAINT revisions_entry_kind_fk
    FOREIGN KEY (entry_id, kind) REFERENCES content.entries(id, kind) ON DELETE CASCADE;

-- Validate the shape of each revision, even for writes outside the repository.
CREATE FUNCTION content.valid_metadata(kind text, metadata jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT coalesce(jsonb_typeof(metadata) = 'object' AND CASE kind
        WHEN 'garden_note' THEN
            metadata - 'maturity' = '{}'::jsonb
            AND metadata->>'maturity' IN ('seedling', 'budding', 'evergreen')
        WHEN 'blog_post' THEN
            metadata - ARRAY['coverImage', 'series'] = '{}'::jsonb
            AND (NOT metadata ? 'coverImage' OR (jsonb_typeof(metadata->'coverImage') = 'string'
                AND length(metadata->>'coverImage') BETWEEN 1 AND 2048))
            AND (NOT metadata ? 'series' OR (jsonb_typeof(metadata->'series') = 'string'
                AND length(btrim(metadata->>'series')) BETWEEN 1 AND 160))
        WHEN 'music_review' THEN
            metadata - ARRAY['artist', 'album', 'rating', 'artwork', 'listeningLinks'] = '{}'::jsonb
            AND jsonb_typeof(metadata->'artist') = 'string' AND length(btrim(metadata->>'artist')) BETWEEN 1 AND 200
            AND jsonb_typeof(metadata->'album') = 'string' AND length(btrim(metadata->>'album')) BETWEEN 1 AND 200
            AND CASE WHEN NOT metadata ? 'rating' THEN true
                WHEN jsonb_typeof(metadata->'rating') = 'number' THEN (metadata->>'rating')::numeric BETWEEN 0 AND 10
                ELSE false END
            AND (NOT metadata ? 'artwork' OR (jsonb_typeof(metadata->'artwork') = 'string'
                AND length(metadata->>'artwork') BETWEEN 1 AND 2048))
            AND CASE WHEN NOT metadata ? 'listeningLinks' THEN true
                WHEN jsonb_typeof(metadata->'listeningLinks') = 'array' THEN
                    jsonb_array_length(metadata->'listeningLinks') <= 10 AND NOT EXISTS (
                        SELECT 1 FROM jsonb_array_elements(metadata->'listeningLinks') AS link
                        WHERE jsonb_typeof(link) <> 'object' OR link - ARRAY['label', 'url'] <> '{}'::jsonb
                        OR coalesce(jsonb_typeof(link->'label') <> 'string' OR length(btrim(link->>'label')) NOT BETWEEN 1 AND 80, true)
                        OR coalesce(jsonb_typeof(link->'url') <> 'string' OR length(link->>'url') NOT BETWEEN 1 AND 2048, true)
                    )
                ELSE false END
        ELSE false END, false);
$$;
ALTER TABLE content.revisions ADD CONSTRAINT revisions_metadata_valid CHECK (content.valid_metadata(kind, metadata));
CREATE TRIGGER revisions_immutable BEFORE UPDATE ON content.revisions
    FOR EACH ROW EXECUTE FUNCTION content.reject_revision_update();

CREATE FUNCTION content.reject_kind_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.kind <> OLD.kind THEN
        RAISE EXCEPTION 'Content kind is stable; create a new entry instead' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER entries_kind_immutable BEFORE UPDATE OF kind ON content.entries
    FOR EACH ROW EXECUTE FUNCTION content.reject_kind_change();

-- Rebuild the search document to include review artists/albums and blog series.
ALTER TABLE content.revisions DROP COLUMN search_document;
ALTER TABLE content.revisions ADD COLUMN search_document tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', title), 'A') ||
    setweight(to_tsvector('english', summary || ' ' || coalesce(metadata->>'artist', '') || ' ' ||
        coalesce(metadata->>'album', '') || ' ' || coalesce(metadata->>'series', '')), 'B') ||
    setweight(to_tsvector('english', body), 'C')
) STORED;
CREATE INDEX content_revisions_search_idx ON content.revisions USING gin(search_document);

ALTER TABLE content.slugs RENAME COLUMN note_id TO entry_id;
ALTER TABLE content.slugs ADD COLUMN kind text NOT NULL DEFAULT 'garden_note';
ALTER TABLE content.slugs DROP CONSTRAINT note_slugs_pkey;
ALTER TABLE content.slugs ADD PRIMARY KEY (kind, slug);
ALTER TABLE content.slugs DROP CONSTRAINT note_slugs_note_id_fkey;
ALTER TABLE content.slugs ADD CONSTRAINT slugs_entry_kind_fk
    FOREIGN KEY (entry_id, kind) REFERENCES content.entries(id, kind) ON DELETE CASCADE;

ALTER TABLE content.entry_tags RENAME COLUMN note_id TO entry_id;
ALTER TABLE content.links RENAME COLUMN source_note_id TO source_entry_id;
ALTER TABLE content.links ADD COLUMN target_kind text NOT NULL DEFAULT 'garden_note'
    CHECK (target_kind IN ('garden_note', 'blog_post', 'music_review'));
ALTER TABLE content.links DROP CONSTRAINT note_links_pkey;
ALTER TABLE content.links ADD PRIMARY KEY (source_entry_id, target_kind, target_slug);
DROP INDEX content.note_links_target_slug_idx;
CREATE INDEX content_links_target_idx ON content.links(target_kind, target_slug, source_entry_id);
CREATE INDEX content_entries_kind_published_idx ON content.entries(kind, last_published_at DESC, id DESC)
    WHERE published_revision_id IS NOT NULL AND archived_at IS NULL;

REVOKE ALL ON SCHEMA content FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA content FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA content FROM PUBLIC;
