/**
 * themes/registry.ts — single source of truth for the NeuroClaw dashboard
 * theme engine.
 *
 * A "theme" is a named CSS custom-property surface. Nothing else changes —
 * no layout, no routing, no component logic. Each entry's `tokens` map is
 * emitted verbatim as `:root[data-theme="<id>"] { --k: v; ... }` (see
 * `generateThemeCss` below), plus a non-root `[data-theme="<id>"]` copy of
 * the same rule so any element (e.g. a swatch preview chip in the picker)
 * can locally scope itself to a theme's colors without touching
 * `document.documentElement`.
 *
 * Adding a new theme (Asia's Sanctuary / Phosphor / Glacier) is exactly:
 * push one more `ThemeDef` onto `THEMES`. No other file needs to change —
 * the registry drives the generated CSS (via the Vite virtual-module plugin
 * in vite.config.ts) and the live picker in page-settings.jsx's ThemesTab.
 */

export type ThemeMode = 'dark' | 'light';

export interface ThemePreview {
  /** Page background — used for the swatch's own background. */
  bg: string;
  /** A panel/surface color — used for the swatch's inner chip. */
  surface: string;
  /** The theme's accent — used for the swatch's highlight dot. */
  accent: string;
  /** Primary text color — used for the swatch's label dot contrast check. */
  text: string;
}

export interface ThemeDef {
  id: string;
  label: string;
  description: string;
  mode: ThemeMode;
  /** Small metadata used to render the swatch preview without duplicating
   *  the full token surface in JS — actual swatch coloring is done via CSS
   *  vars scoped to `[data-theme]`, this is just for sorting/labels/a11y. */
  preview: ThemePreview;
  /** Full CSS custom-property surface for this theme, keyed by `--var-name`.
   *  Values may reference other tokens in the same theme via `var(--x)` —
   *  they're emitted into the same CSS rule so that resolves correctly. */
  tokens: Record<string, string>;
}

export const DEFAULT_THEME_ID = 'neon-grid';

// ── Neon Grid — current live v2 look ("v3") ─────────────────────────────────
// Verbatim port of the :root block that used to live inline in
// src/dashboard/v2/index.html (the "Hybrid palette (v3)" block).
const NEON_GRID: ThemeDef = {
  id: 'neon-grid',
  label: 'Neon Grid',
  description: 'Cyberpunk magenta/cyan neon on black. The original v3 look.',
  mode: 'dark',
  preview: { bg: '#0b0f14', surface: '#10161e', accent: '#00b7ff', text: '#e6f1f8' },
  tokens: {
    '--bg-0': '#0b0f14',
    '--bg-1': '#0e131a',
    '--panel': '#10161e',
    '--line': '#1c2733',
    '--line-soft': '#161f29',
    '--text': '#e6f1f8',
    '--text-soft': '#8fa3b3',
    '--muted': '#5b6b7a',
    '--muted-2': '#33424f',
    '--accent': '#00b7ff',
    '--accent-2': '#00f5d4',
    '--violet': '#a78bfa',
    '--amber': '#e8b341',
    '--danger': '#fb3b5f',
    '--boundary': '#e0a949',
    '--green': '#2dd4a7',
    '--line-hard': '#26323f',
    '--glow-neon': '0 0 0 1px var(--line-hard)',
    '--glow-soft': 'none',
    '--mono': "'JetBrains Mono', ui-monospace, monospace",
    '--display': "'Space Grotesk', system-ui, sans-serif",
    // Text painted directly on a solid --accent/--accent-2 surface (buttons,
    // avatar badges). White reads well against this theme's bright cyan-blue
    // accent; Odyssey's lighter accent needs the opposite (near-black), which
    // is exactly why this is its own token rather than reusing --text.
    '--icon-on-accent': '#fff',
    // NOTE: v2's .app shell grid is hardcoded (240px sidebar / 56px topbar /
    // 32px footer — not var-driven), so --chat-h must match that fixed
    // layout for BOTH themes. Do not swap this per-theme or the chat page
    // height will drift from the real rendered topbar/footer height.
    '--chat-h': 'calc(100vh - 56px - 32px - 32px)',
    '--chat-min-h': '580px',
  },
};

// ── Odyssey — v4 redesign token set ─────────────────────────────────────────
// Verbatim port of the :root block from src/dashboard/v4/v4.css (lines 1-106:
// the token block + "legacy aliases so inline styles and v2 pages keep
// rendering" block), so existing v2 pages/components render unchanged.
const ODYSSEY: ThemeDef = {
  id: 'odyssey',
  label: 'Odyssey',
  description: 'Warm charcoal + vivid cyan-blue. The v4 redesign token set.',
  mode: 'dark',
  preview: { bg: '#0E1015', surface: '#181C24', accent: '#5BCEFF', text: '#F4F4F5' },
  tokens: {
    // Backgrounds
    '--bg-canvas': '#0E1015',
    '--bg-base': '#13161C',
    '--surface-1': '#181C24',
    '--surface-2': '#20252F',
    '--surface-elevated': '#2A303C',
    // Text
    '--text-primary': '#F4F4F5',
    '--text-secondary': '#C4C5C9',
    '--text-tertiary': '#8B8B94',
    '--text-disabled': '#6A6B72',
    '--text-inverted': '#0B0C10',
    // Borders
    '--border-subtle': 'rgba(244, 244, 245, 0.08)',
    '--border-default': 'rgba(244, 244, 245, 0.16)',
    '--border-strong': 'rgba(244, 244, 245, 0.28)',
    // Accent
    '--accent': '#5BCEFF',
    '--accent-hover': '#7DD8FF',
    '--accent-active': '#4AA8E0',
    '--accent-soft': 'rgba(91, 206, 255, 0.14)',
    '--accent-soft-strong': 'rgba(91, 206, 255, 0.26)',
    // Semantic
    '--success': '#6EE7B7',
    '--warning': '#FCD34D',
    '--error': '#FCA5A5',
    '--info': 'var(--accent)',
    // Icon ramp
    '--icon-default': '#BFC1C7',
    '--icon-hover': '#F4F4F5',
    '--icon-active': 'var(--accent)',
    '--icon-disabled': '#6A6B72',
    '--icon-on-accent': 'var(--text-inverted)',
    // Interaction states
    '--state-hover-bg': 'rgba(237, 242, 247, 0.06)',
    '--state-active-bg': 'rgba(237, 242, 247, 0.10)',
    '--focus-ring': '0 0 0 2px rgba(91, 206, 255, 0.40)',
    // Legacy aliases — keep every existing v2 var name resolvable
    '--accent-2': 'var(--accent)',
    '--accent-muted-bg': 'var(--accent-soft)',
    '--green': 'var(--success)',
    '--amber': 'var(--warning)',
    '--danger': 'var(--error)',
    '--violet': 'var(--accent)',
    '--boundary': 'var(--warning)',
    '--text': 'var(--text-primary)',
    '--text-soft': 'var(--text-secondary)',
    '--text-muted': 'var(--text-tertiary)',
    '--muted': 'var(--text-tertiary)',
    '--muted-2': 'var(--text-disabled)',
    '--bg-void': 'var(--bg-canvas)',
    '--bg-0': 'var(--bg-canvas)',
    '--bg-1': 'var(--bg-base)',
    '--bg-hover': 'var(--state-hover-bg)',
    '--bg-elevated': 'var(--surface-2)',
    '--panel': 'var(--surface-1)',
    '--line': 'var(--border-default)',
    '--line-soft': 'var(--border-subtle)',
    '--line-hard': 'var(--border-strong)',
    '--border': 'var(--border-default)',
    // Elevation
    '--shadow-sm': '0 1px 2px rgba(0, 0, 0, 0.24)',
    '--shadow-md': '0 4px 12px rgba(0, 0, 0, 0.28)',
    '--shadow-lg': '0 12px 32px rgba(0, 0, 0, 0.36)',
    '--glow-soft': 'none',
    '--glow-neon': 'inset 0 0 0 1px var(--border-strong)',
    // Type
    '--mono': "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
    '--display': "'Inter', system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
    // Radius
    '--radius-sm': '10px',
    '--radius-md': '14px',
    '--radius-lg': '18px',
    '--radius-xl': '24px',
    '--radius-full': '999px',
    // Shell dimensions (unused by v2's fixed-layout shell today — kept for
    // fidelity with v4.css and for the day v2's shell adopts them).
    '--shell-sidebar-width': '264px',
    '--shell-sidebar-rail': '80px',
    '--shell-topbar-height': '68px',
    '--shell-footer-height': '44px',
    '--shell-pad': '18px',
    '--shell-gap': '18px',
    // NOTE: deliberately NOT ported verbatim from v4.css. v2's .app shell grid
    // is hardcoded to 56px topbar / 32px footer regardless of theme (see
    // NEON_GRID's comment above) — reusing v4's --shell-topbar-height (68px)
    // here would desync --chat-h from the real rendered layout and shrink/grow
    // the chat pane by ~24px under Odyssey. Match the real v2 layout instead.
    '--chat-h': 'calc(100vh - 56px - 32px - 32px)',
    '--chat-min-h': '580px',
  },
};

export const THEMES: ThemeDef[] = [NEON_GRID, ODYSSEY];

export function findTheme(id: string | null | undefined): ThemeDef {
  return THEMES.find(t => t.id === id) ?? THEMES.find(t => t.id === DEFAULT_THEME_ID) ?? THEMES[0];
}

/** Emits the CSS rule(s) for a single theme: root scope + a non-root scope
 *  (for isolated swatch previews) + a bare :root default for the default theme
 *  so pre-JS/no-JS paints still land on the right theme. */
function ruleFor(theme: ThemeDef): string {
  const decls = Object.entries(theme.tokens)
    .map(([k, v]) => `  ${k}: ${v};`)
    .join('\n');
  const selectors = [`:root[data-theme="${theme.id}"]`, `[data-theme="${theme.id}"]`];
  if (theme.id === DEFAULT_THEME_ID) selectors.push(':root:not([data-theme])');
  return `${selectors.join(',\n')} {\n${decls}\n}`;
}

export function generateThemeCss(themes: ThemeDef[] = THEMES): string {
  return themes.map(ruleFor).join('\n\n') + '\n';
}
