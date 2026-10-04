/* Docs — wiki-style sidebar + markdown article pane */

/**
 * Age banner for an article, from its last COMMIT date (never its mtime — in a
 * checkout mtime is the deploy timestamp, identical for every file).
 *
 * This exists because staleness was previously invisible here. A CLI freshness
 * script had been in the repo for months; nothing ran it, so a corpus that had
 * drifted into documenting a deleted provider, 7 nonexistent env vars and 3
 * nonexistent tools looked exactly as authoritative as a current page. A
 * reader had no signal at all. The companion hard check lives in
 * src/dashboard/docs-accuracy.test.ts; this is the human-facing half.
 *
 * Renders nothing when the date is unknown. A missing date must not become a
 * guessed one — "unknown age" and "fresh" are different claims.
 */
const Freshness = ({ iso }) => {
  if (!iso) return null;
  const then = new Date(iso);
  if (isNaN(then.getTime())) return null;
  const days = Math.floor((Date.now() - then.getTime()) / 86400000);
  // 120d is a judgement, not a measurement: it is wide enough that a settled
  // article does not nag, and narrow enough that the May-2026 corpus which
  // prompted this would every one of it have been flagged.
  const stale = days >= 120;
  const date = then.toISOString().slice(0, 10);
  return (
    <div className="mono" style={{
      fontSize: 11, marginBottom: 12, display: 'flex', gap: 6, alignItems: 'center',
      color: stale ? 'var(--warn, #d9a441)' : 'var(--text-soft)',
    }}>
      <span>Updated {date}</span>
      {stale && (
        <span title="Source files have likely moved since this was written. Verify against the code before relying on it.">
          · {days} days old — verify against source
        </span>
      )}
    </div>
  );
};

const Docs = () => {
  const [tree, setTree] = React.useState(null);     // null = loading; [] = empty
  const [active, setActive] = React.useState(null); // { section, slug } or null
  const [article, setArticle] = React.useState(null);
  const [articleErr, setArticleErr] = React.useState(null);
  const [renderErr, setRenderErr] = React.useState(false);
  const [openSections, setOpenSections] = React.useState({}); // sectionSlug -> bool, default open
  const [mobilePane, setMobilePane] = React.useState('list'); // 'list' | 'article' — narrow-viewport toggle

  // Initial deep-link: ?article=section/slug from the URL
  React.useEffect(() => {
    const m = (location.search.match(/[?&]article=([^&]+)/) || [])[1];
    if (m) {
      const decoded = decodeURIComponent(m);
      const slash = decoded.indexOf('/');
      if (slash > 0) {
        setActive({ section: decoded.slice(0, slash), slug: decoded.slice(slash + 1) });
      }
    }
  }, []);

  // Load the tree once
  React.useEffect(() => {
    let alive = true;
    window.NC_API.get('/api/docs/tree').then(d => {
      if (!alive) return;
      const sections = d?.sections || [];
      setTree(sections);
      const open = {};
      for (const s of sections) open[s.slug] = true;
      setOpenSections(open);
      // Auto-select first non-external article if none picked yet
      if (!active) {
        for (const s of sections) {
          for (const a of s.articles) {
            if (!a.external_url) { setActive({ section: s.slug, slug: a.slug }); return; }
          }
        }
      }
    }).catch(() => alive && setTree([]));
    return () => { alive = false; };
  }, []);

  // Load the active article whenever it changes
  React.useEffect(() => {
    if (!active) { setArticle(null); return; }
    setArticleErr(null);
    setRenderErr(false);
    setMobilePane('article');
    window.NC_API.get(`/api/docs/article/${active.section}/${active.slug}`)
      .then(d => setArticle(d?.article || null))
      .catch(e => {
        setArticle(null);
        setArticleErr(String(e?.message || e));
      });
    const params = new URLSearchParams(location.search);
    params.set('article', `${active.section}/${active.slug}`);
    history.replaceState(null, '', `${location.pathname}?${params}`);
  }, [active?.section, active?.slug]);

  const html = React.useMemo(() => {
    if (!article || !window.marked) return '';
    try {
      const m = window.marked;
      const fn = typeof m.parse === 'function' ? m.parse.bind(m) : (typeof m === 'function' ? m : null);
      if (!fn) return article.markdown;
      return fn(article.markdown, { mangle: false, headerIds: true });
    } catch {
      setRenderErr(true);
      return '';
    }
  }, [article]);

  return (
    <div>
      <PageHeader title="Docs" subtitle="// wiki · reference articles agents & you maintain"/>

      <div className="nt-mobile-tabs">
        <button className={`nc-btn ghost ${mobilePane === 'list' ? 'active' : ''}`} onClick={() => setMobilePane('list')}><Icon name="sessions" size={12}/> Sections</button>
        <button className={`nc-btn ghost ${mobilePane === 'article' ? 'active' : ''}`} onClick={() => setMobilePane('article')} disabled={!active}><Icon name="docs" size={12}/> Article</button>
      </div>

      <div className="nt-split">
        <aside className={`mem-rail ${mobilePane === 'article' ? 'nt-mobile-hide' : ''}`} style={{ overflowY: 'auto', maxHeight: 'calc(100vh - 180px)' }}>
          {tree === null && <div className="muted mono" style={{ padding: '8px 10px', fontSize: 11 }}>Loading…</div>}
          {tree && tree.length === 0 && <div className="muted mono" style={{ padding: '8px 10px', fontSize: 11 }}>No articles yet. Drop a markdown file in <code>docs/wiki/&lt;section&gt;/&lt;slug&gt;.md</code>.</div>}
          {tree && tree.map(section => (
            <div key={section.slug} style={{ marginBottom: 6 }}>
              <div
                className="label-tiny"
                style={{ padding: '8px 10px 4px', cursor: 'pointer', display: 'flex', justifyContent: 'space-between', userSelect: 'none' }}
                onClick={() => setOpenSections(s => ({ ...s, [section.slug]: !s[section.slug] }))}
              >
                <span>{section.title}</span>
                <span className="muted" style={{ fontSize: 9 }}>{openSections[section.slug] ? '▾' : '▸'}</span>
              </div>
              {openSections[section.slug] && section.articles.map(a => {
                const isActive = active && active.section === section.slug && active.slug === a.slug;
                if (a.external_url) {
                  return (
                    <a key={a.slug} href={a.external_url} target="_blank" rel="noopener noreferrer"
                       className="mono mem-type-row"
                       style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, color: 'var(--text-soft)', textDecoration: 'none' }}>
                      <span>{a.title}</span>
                      <span className="muted" style={{ fontSize: 9 }}>↗</span>
                    </a>
                  );
                }
                return (
                  <div key={a.slug}
                       className={`mono mem-type-row ${isActive ? 'is-active' : ''}`}
                       onClick={() => setActive({ section: section.slug, slug: a.slug })}
                       style={{ fontSize: 12, color: isActive ? 'var(--accent)' : 'var(--text-soft)' }}
                  >{a.title}</div>
                );
              })}
            </div>
          ))}
        </aside>

        <section className={mobilePane === 'list' ? 'nt-mobile-hide' : ''} style={{ minWidth: 0, overflowY: 'auto' }}>
          {!active && tree && tree.length > 0 && (
            <div className="muted mono" style={{ fontSize: 12 }}>Pick an article from the sidebar to begin.</div>
          )}
          {articleErr && (
            <div className="mem-panel" style={{ borderLeft: '2px solid var(--danger)' }}>
              <div className="mono" style={{ color: 'var(--danger)' }}>Article not found</div>
              <div className="muted mono" style={{ fontSize: 11, marginTop: 4 }}>{articleErr}</div>
            </div>
          )}
          {article && (
            <>
              <div className="label-tiny muted" style={{ marginBottom: 8 }}>{tree?.find(s => s.slug === article.section)?.title || article.section}</div>
              <Freshness iso={article.last_updated}/>
              {renderErr && (
                <div className="muted mono" style={{ fontSize: 11, marginBottom: 12 }}>Couldn't render this article. Showing raw source.</div>
              )}
              {renderErr ? (
                <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'var(--mono)', fontSize: 12 }}>{article.markdown}</pre>
              ) : (
                <div className="nc-prose" dangerouslySetInnerHTML={{ __html: html }}/>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
};

window.Docs = Docs;
