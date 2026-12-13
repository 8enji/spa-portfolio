check it out! [bencharest.com](https://www.bencharest.com)

figured it was time to update my personal website...

here is my shot at a minimalistic single page application. 

<img width="1648" height="1712" alt="Screenshot 2026-02-15 at 1 48 19 PM" src="https://github.com/user-attachments/assets/407688d0-78bf-4f6c-b95c-cbc4867ff582" />

side note: antigravity >>> 

## Content backend

Garden notes, blog posts, and music reviews share a Postgres layer with versioned Markdown and metadata, atomic publishing, search, tags, and links across content types. See [setup, API, and testing instructions](docs/content-database.md).

Use Node 24. Run `npm ci`, `npm run typecheck`, and `npm run test:db` (Docker required unless a dedicated `TEST_DATABASE_URL` is configured).
