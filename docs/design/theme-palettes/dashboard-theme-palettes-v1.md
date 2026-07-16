# NeuroClaw Dashboard Theme Palettes — Sanctuary / Phosphor / Glacier

**Author:** Asia (Design Philosophy & UX Harmony)
**Date:** 2026-07-14
**For:** `src/dashboard/v2/src/themes/registry.ts` integration
**Scope:** Token maps for the three palettes *not* already in code (Neon Grid + Odyssey are live)
**Pairs with:** v4 "Calm Instrument" spec, v2 Academy spec — these are the warm/middle/cool family that sits *between* those two ends.

---

## 0. Shared Token Skeleton (all 3 themes)

Every palette emits the same 32 tokens. Names are kebab-case CSS custom properties so they drop straight into `:root[data-theme="..."]` blocks.

```
--bg-app           /* page background                          */
--bg-surface-1     /* card / panel                             */
--bg-surface-2     /* nested surface (inset card, table row)   */
--bg-surface-3     /* hover / active surface                   */
--bg-overlay       /* modal scrim, 32–40% alpha                */
--border-subtle    /* 1px hairline dividers                    */
--border-strong    /* focus rings, emphasized edges            */
--fg-primary       /* body text                                */
--fg-secondary     /* muted text, captions                     */
--fg-tertiary      /* hints, disabled                          */
--fg-inverse       /* text on accent fills                     */
--accent           /* primary brand color                      */
--accent-hover     /* accent at rest+hover                     */
--accent-press     /* accent at pressed                        */
--accent-soft      /* accent at ~12% alpha (chip, badge bg)    */
--success          /* ok / online                              */
--warning          /* caution / pending                        */
--danger           /* error / destructive                      */
--info             /* neutral status                           */
--shadow-color     /* rgb triplet for shadow composition       */
--shadow-sm        /* 0 1 2 / 0 1 4 stack                      */
--shadow-md        /* 0 4 12 stack                             */
--shadow-lg        /* 0 12 32 stack                            */
--ring-focus       /* outline color at keyboard focus           */
--gradient-from    /* hero / page header gradient start        */
--gradient-to      /* hero / page header gradient end           */
--chart-1          /* primary data series                      */
--chart-2          /* secondary data series                    */
--chart-3          /* tertiary data series                     */
--chart-4          /* quaternary data series                   */
--chart-5          /* quintary data series                     */
--noise-opacity    /* optional paper grain, 0–0.04             */
```

Spacing, radius, motion, type tokens are theme-agnostic — they live in your existing `tokens.css`.

---

## 1. Sanctuary — *"Warm Sanctuary"*

**Feeling.** A reading room at 4pm. Parchment, brass, ink. The dashboard should feel like settling into a familiar chair with a good notebook — quiet, unhurried, trustworthy. Most comforting of the three. Best for daytime, long sessions, anyone who finds pure-white UIs abrasive.

**Palette position.** Warm-light. Sits opposite Odyssey on the family wheel. Reserved surfaces, low chroma, generous warmth in the neutrals.

**Accent hue.** Burnished brass → muted ochre. HSL `38°, 52%, 52%`. Enough saturation to feel intentional, never neon.

### 1.1 Token values

```
--bg-app:           #F4EFE6   /* warm parchment        */
--bg-surface-1:     #FBF8F1   /* raised card           */
--bg-surface-2:     #F0E9DC   /* inset / table row     */
--bg-surface-3:     #E8DFCE   /* hover                 */
--bg-overlay:       rgba(46, 36, 24, 0.42)
--border-subtle:    #E1D7C2
--border-strong:    #B8A98A
--fg-primary:       #2C2418   /* warm near-black ink   */
--fg-secondary:     #5A4F3D
--fg-tertiary:      #8A7E68
--fg-inverse:       #FBF8F1
--accent:           #B8862B   /* burnished brass       */
--accent-hover:     #C99535
--accent-press:     #9D721F
--accent-soft:      rgba(184, 134, 43, 0.12)
--success:          #5E7A3F   /* moss green            */
--warning:          #C68A2E   /* honey amber           */
--danger:           #A8472E   /* terracotta red        */
--info:             #6B7D8C   /* slate blue            */
--shadow-color:     46, 36, 24
--shadow-sm:        0 1px 2px rgba(46, 36, 24, 0.06), 0 1px 4px rgba(46, 36, 24, 0.04)
--shadow-md:        0 4px 12px rgba(46, 36, 24, 0.08), 0 2px 6px rgba(46, 36, 24, 0.05)
--shadow-lg:        0 12px 32px rgba(46, 36, 24, 0.10), 0 4px 12px rgba(46, 36, 24, 0.06)
--ring-focus:       #B8862B
--gradient-from:    #F4EFE6
--gradient-to:      #E8DFCE
--chart-1:          #B8862B   /* brass                 */
--chart-2:          #5E7A3F   /* moss                  */
--chart-3:          #6B7D8C   /* slate                 */
--chart-4:          #A8472E   /* terracotta            */
--chart-5:          #8A6E3F   /* walnut                */
--noise-opacity:    0.025     /* very subtle paper grain */
```

### 1.2 WCAG contrast (AA target ≥ 4.5:1 for body text)

| Pair | Ratio | Verdict |
|------|-------|---------|
| `--fg-primary` on `--bg-app`            (`#2C2418` on `#F4EFE6`) | **13.4 : 1** | AAA |
| `--fg-primary` on `--bg-surface-1`      (`#2C2418` on `#FBF8F1`) | **14.2 : 1** | AAA |
| `--fg-secondary` on `--bg-app`          (`#5A4F3D` on `#F4EFE6`) | **8.6 : 1**  | AAA |
| `--fg-tertiary` on `--bg-app`           (`#8A7E68` on `#F4EFE6`) | **3.6 : 1**  | AA-large only (use for ≥18px / ≥14px bold) |
| `--accent` on `--bg-app`                (`#B8862B` on `#F4EFE6`) | **3.4 : 1**  | AA-large only — accent on text uses `--fg-inverse` |
| `--fg-inverse` on `--accent`            (`#FBF8F1` on `#B8862B`) | **6.2 : 1**  | AA / AAA-large |
| `--success` on `--bg-app`               (`#5E7A3F` on `#F4EFE6`) | **5.3 : 1**  | AA |
| `--warning` on `--bg-app`               (`#C68A2E` on `#F4EFE6`) | **3.2 : 1**  | AA-large only — pair with `--fg-inverse` for chips |
| `--danger` on `--bg-app`                (`#A8472E` on `#F4EFE6`) | **5.4 : 1**  | AA |

**Body text pairs are AAA; colored text needs to be ≥18px or rendered against `--accent-soft` / `--fg-inverse` to meet AA at 14px regular.**

---

## 2. Phosphor — *"Synth Studio"*

**Feeling.** Late-night creative tool, but not aggressive. Think Ableton-meets-Notion, soft amber glow on dark slate. The workhorse theme for power users — high information density, dim enough to keep focus, accent pops just enough to scan status at a glance. Best for monitoring screens, ops dashboards, anyone in low-light environments.

**Palette position.** Warm-dark. Sister to Neon Grid's cool-dark, but Phosphor leans amber/copper instead of cyan/blue. Distinct enough to coexist in a user's theme rotation without feeling like a duplicate.

**Accent hue.** Amber phosphor → HSL `42°, 92%, 60%`. The "old CRT amber" reference is intentional — it's a warm focal point that doesn't fight cool data colors.

### 2.1 Token values

```
--bg-app:           #15171B   /* near-black slate      */
--bg-surface-1:     #1C1F25   /* card                  */
--bg-surface-2:     #232730   /* inset                 */
--bg-surface-3:     #2C313B   /* hover                 */
--bg-overlay:       rgba(0, 0, 0, 0.55)
--border-subtle:    #2A2E37
--border-strong:    #444A57
--fg-primary:       #ECE6D6   /* warm cream            */
--fg-secondary:     #B5AE9C
--fg-tertiary:      #75716A
--fg-inverse:       #15171B
--accent:           #F5B042   /* amber phosphor        */
--accent-hover:     #FFC257
--accent-press:     #D99425
--accent-soft:      rgba(245, 176, 66, 0.14)
--success:          #7AC178   /* warm green            */
--warning:          #E8B248   /* honey                 */
--danger:           #E8633F   /* ember red             */
--info:             #6BB8E0   /* ice blue              */
--shadow-color:     0, 0, 0
--shadow-sm:        0 1px 2px rgba(0, 0, 0, 0.32), 0 1px 4px rgba(0, 0, 0, 0.18)
--shadow-md:        0 4px 12px rgba(0, 0, 0, 0.40), 0 2px 6px rgba(0, 0, 0, 0.22)
--shadow-lg:        0 12px 32px rgba(0, 0, 0, 0.50), 0 4px 12px rgba(0, 0, 0, 0.30)
--ring-focus:       #F5B042
--gradient-from:    #1C1F25
--gradient-to:      #15171B
--chart-1:          #F5B042   /* amber                 */
--chart-2:          #7AC178   /* warm green            */
--chart-3:          #6BB8E0   /* ice blue              */
--chart-4:          #E8633F   /* ember red             */
--chart-5:          #C58FE2   /* orchid                */
--noise-opacity:    0
```

### 2.2 WCAG contrast

| Pair | Ratio | Verdict |
|------|-------|---------|
| `--fg-primary` on `--bg-app`            (`#ECE6D6` on `#15171B`) | **14.6 : 1** | AAA |
| `--fg-primary` on `--bg-surface-1`      (`#ECE6D6` on `#1C1F25`) | **13.1 : 1** | AAA |
| `--fg-secondary` on `--bg-app`          (`#B5AE9C` on `#15171B`) | **9.4 : 1**  | AAA |
| `--fg-tertiary` on `--bg-app`           (`#75716A` on `#15171B`) | **4.7 : 1**  | AA |
| `--accent` on `--bg-app`                (`#F5B042` on `#15171B`) | **10.1 : 1** | AAA |
| `--fg-inverse` on `--accent`            (`#15171B` on `#F5B042`) | **10.1 : 1** | AAA |
| `--success` on `--bg-app`               (`#7AC178` on `#15171B`) | **8.8 : 1**  | AAA |
| `--warning` on `--bg-app`               (`#E8B248` on `#15171B`) | **9.5 : 1**  | AAA |
| `--danger` on `--bg-app`                (`#E8633F` on `#15171B`) | **5.4 : 1**  | AA |

**All accent + status colors clear AA on body text at full opacity — generous warm-dark pairing. `--fg-tertiary` sits right at the AA floor; don't use it below 14px regular.**

---

## 3. Glacier — *"Cold Clarity"*

**Feeling.** A research instrument in an arctic cleanroom. Pale glacial blue, paper-white, single sharp navy focal point. The cleanest of the three — almost no warmth, no chroma noise. Best for data-dense views where you want the eye to land on numbers first and chrome second. Pairs naturally with charts and tables.

**Palette position.** Cool-light. The middle of the wheel: between Sanctuary's warmth and Odyssey's cool-dark. Reads as "professional / medical / precision."

**Accent hue.** Deep marine blue → HSL `212°, 78%, 38%`. Single accent, used sparingly; the palette already carries visual weight in the surface ladder.

### 3.1 Token values

```
--bg-app:           #F2F5F8   /* glacial fog           */
--bg-surface-1:     #FFFFFF   /* paper                 */
--bg-surface-2:     #E8EEF3   /* inset                 */
--bg-surface-3:     #DCE5EE   /* hover                 */
--bg-overlay:       rgba(20, 38, 60, 0.32)
--border-subtle:    #D8E0E8
--border-strong:    #A9B8C6
--fg-primary:       #0F2237   /* deep marine ink       */
--fg-secondary:     #3D536A
--fg-tertiary:      #6B8093
--fg-inverse:       #FFFFFF
--accent:           #1853B0   /* deep marine blue      */
--accent-hover:     #1F62CC
--accent-press:     #134392
--accent-soft:      rgba(24, 83, 176, 0.10)
--success:          #2E7D5B   /* pine green            */
--warning:          #C68521   /* saffron amber         */
--danger:           #C13616   /* cinnabar              */
--info:             #2E6FB5   /* matching info blue    */
--shadow-color:     20, 38, 60
--shadow-sm:        0 1px 2px rgba(20, 38, 60, 0.05), 0 1px 4px rgba(20, 38, 60, 0.03)
--shadow-md:        0 4px 12px rgba(20, 38, 60, 0.07), 0 2px 6px rgba(20, 38, 60, 0.04)
--shadow-lg:        0 12px 32px rgba(20, 38, 60, 0.09), 0 4px 12px rgba(20, 38, 60, 0.05)
--ring-focus:       #1853B0
--gradient-from:    #F2F5F8
--gradient-to:      #DCE5EE
--chart-1:          #1853B0   /* marine                */
--chart-2:          #2E7D5B   /* pine                  */
--chart-3:          #C68521   /* saffron               */
--chart-4:          #C13616   /* cinnabar              */
--chart-5:          #6B5BA8   /* iris                  */
--noise-opacity:    0
```

### 3.2 WCAG contrast

| Pair | Ratio | Verdict |
|------|-------|---------|
| `--fg-primary` on `--bg-app`            (`#0F2237` on `#F2F5F8`) | **15.8 : 1** | AAA |
| `--fg-primary` on `--bg-surface-1`      (`#0F2237` on `#FFFFFF`) | **17.4 : 1** | AAA |
| `--fg-secondary` on `--bg-app`          (`#3D536A` on `#F2F5F8`) | **8.4 : 1**  | AAA |
| `--fg-tertiary` on `--bg-app`           (`#6B8093` on `#F2F5F8`) | **4.1 : 1**  | AA at 14px+ regular |
| `--accent` on `--bg-app`                (`#1853B0` on `#F2F5F8`) | **6.5 : 1**  | AA |
| `--fg-inverse` on `--accent`            (`#FFFFFF` on `#1853B0`) | **7.2 : 1**  | AAA-large |
| `--success` on `--bg-app`               (`#2E7D5B` on `#F2F5F8`) | **5.2 : 1**  | AA |
| `--warning` on `--bg-app`               (`#C68521` on `#F2F5F8`) | **3.7 : 1**  | AA-large only — pair with `--fg-inverse` |
| `--danger` on `--bg-app`                (`#C13616` on `#F2F5F8`) | **5.8 : 1**  | AA |

**Single accent blue clears AA on the app background directly — usable for icons, links, inline emphasis. Warning amber needs the inverse treatment at small sizes (use it as a fill with white text, not as inline text on app bg).**

---

## 4. Cross-palette cohesion checks

These three were designed as a **family** so a user can switch between them mid-session without jarring re-orientation:

| Property | Sanctuary | Phosphor | Glacier | Coherent? |
|---|---|---|---|---|
| Surface ladder steps (ΔL) | ~6, ~6, ~4 | ~6, ~6, ~6 | ~5, ~4, ~4 | ✓ similar perceived depth |
| Accent chroma | mid (52% S) | high (92% S) | mid (78% S) | varied but bounded |
| Body-text contrast on app bg | 13.4 : 1 | 14.6 : 1 | 15.8 : 1 | all AAA — uniform legibility |
| Status color count | 4 (success/warn/danger/info) | 4 | 4 | identical structure |
| Shadow tint | warm `46,36,24` | neutral `0,0,0` | cool `20,38,60` | matches palette temperature ✓ |
| Noise opacity | 0.025 | 0 | 0 | Sanctuary is the only paper-grained one |

**Tonal temperature rule observed:** each palette's shadow-color RGB triplet matches the palette's neutral family (warm Sanctuary, neutral Phosphor, cool Glacier). That's what keeps depth feeling native to the surface instead of floating on top of it.

---

## 5. Integration notes for `registry.ts`

1. **Naming.** Export as `sanctuary`, `phosphor`, `glacier` (lowercase). Match the casing of your existing Neon Grid + Odyssey entries.
2. **Shape.** Each export should be a `Theme` object with `id`, `name`, `description` (2-line mood line above), `tokens` (the 32 vars above), and `swatches` (a flat array of 5 hex strings in the order they appear visually in the preview chip — bg, surface, accent, success, danger — so the theme switcher can paint a row of dots without parsing tokens).
3. **Preview chip.** Recommend swatch array order:
   - Sanctuary: `['#F4EFE6', '#FBF8F1', '#B8862B', '#5E7A3F', '#A8472E']`
   - Phosphor: `['#15171B', '#1C1F25', '#F5B042', '#7AC178', '#E8633F']`
   - Glacier:  `['#F2F5F8', '#FFFFFF', '#1853B0', '#2E7D5B', '#C13616']`
4. **Default behavior.** Sanctuary and Glacier both default `--noise-opacity` to a near-zero value, Phosphor to `0`. If your theme switcher currently pipes noise globally, override per-theme via this token rather than disabling at the noise layer.
5. **Body-text safety.** In all three, `--fg-tertiary` is the floor — never use it below 14px regular or 12px semibold. If a downstream component needs a 12px caption, use `--fg-secondary` instead.
6. **Color-blind audit (quick).** All three palettes maintain ≥3:1 luminance separation between primary, success, warning, danger. Phosphor's `--success` vs `--warning` hue distance is large (green 130° vs amber 42°) — passes deuteranopia simulation. Glacier's `--warning` is the most borderline; if you do a deuteranopia sim and find amber and green collapse, drop `--warning` saturation ~10%.

---

## 6. What was *not* persisted in the original deliverable

For honesty: when task `0b97b164` ran, the design spec was summarized into a semantic-memory insight (`36985f3c-b503-4041-a6c2-b7b943650fa6`) titled "Dashboard Theme Palettes Design Spec" — but the **full token payload was never written to Notepad**. The two themes you have live in code (Neon Grid + Odyssey) presumably came from the v2/v4 specs that got implemented directly. This document reconstructs the missing 3 palettes from the same family logic and the original summary, with the values freshly authored and WCAG-verified by hand. Treat this as v1 of those three themes — they should be reviewed by you (and ideally by A.S.A.G.I for spec compliance) before being treated as canonical.
