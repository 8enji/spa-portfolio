-- This row is the cross-process cache fence. Writers update it in the same
-- transaction as public data; a rollback therefore preserves the old fence.
CREATE TABLE content.publication_state (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    generation bigint NOT NULL DEFAULT 1 CHECK (generation > 0)
);
INSERT INTO content.publication_state(id) VALUES (true);
REVOKE ALL ON content.publication_state FROM PUBLIC;
