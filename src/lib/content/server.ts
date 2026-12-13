import "server-only";
import { getContentPool } from "./pool";
import { ContentRepository } from "./repository";

export function getContent(): ContentRepository {
    return new ContentRepository(getContentPool());
}
