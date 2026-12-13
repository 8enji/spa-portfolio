import "server-only";
import { getContentPool } from "./pool";
import { ContentRepository } from "./repository";
import { PublishedContentReader } from "./published";
import type { Pool } from "pg";

export function getContent(): ContentRepository {
    return new ContentRepository(getContentPool());
}

const readers = new WeakMap<Pool, PublishedContentReader>();

export function getPublishedContent(): PublishedContentReader {
    const pool = getContentPool();
    let reader = readers.get(pool);
    if (!reader) {
        reader = new PublishedContentReader(new ContentRepository(pool));
        readers.set(pool, reader);
    }
    return reader;
}
