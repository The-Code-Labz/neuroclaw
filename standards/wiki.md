## Wiki

User-facing docs live in `docs/wiki/<section>/<slug>.md`. The dashboard's **Docs** page (in the OBSERVE nav group) renders them with a sidebar tree on the left and the article body on the right.

To add a page: drop a markdown file with frontmatter into the appropriate section directory. Example:

```markdown
---
title: My new article
order: 50
---

# My new article

Body here.
```

The wiki picks up file changes within ~2s without a restart (`getWikiTree()` mtime cache).

To add a new section: `mkdir docs/wiki/<new-section>/` and add a `_section.yml` with `title` and `order`. To link to external docs instead of inline content, add `external_url: https://...` to the article frontmatter — the sidebar entry will open in a new tab.

Loader: `src/dashboard/wiki-loader.ts`. Routes: `GET /api/docs/tree`, `GET /api/docs/article/:section/:slug`. Page: `src/dashboard/v2/src/page-docs.jsx`.
