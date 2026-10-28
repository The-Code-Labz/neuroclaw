/**
 * Probe sets for scripts/memory-recall-probe.ts — versioned as DATA.
 *
 * Lives under src/ rather than beside the script for two reasons, both learned
 * the hard way while wiring the suite: tsconfig's rootDir is src/, so a test
 * importing from scripts/ fails `tsc --noEmit`; and the script has a top-level
 * `main()`, so importing it to read these arrays RAN THE ENTIRE PROBE against
 * the test's mocked store. Separating the data makes it importable with no
 * side effects at all, which is the only way it can be asserted on.
 */
export const PROBE_SET_VERSION = '2026-10-28.1';

/**
 * Ground truth: 27 realistic agent-workflow queries, hand-curated 2026-10-28
 * against the live vault.
 *
 * `expect` holds TITLE FRAGMENTS, matched case-insensitively as substrings of a
 * hit's title, not whole titles. Deliberate: dream-cycle merging rewrites
 * titles (and mints near-duplicates — "Light Novel Chapter Length" vs "Light
 * novel chapter length preference" vs "Novel Chapter Length Preference" are
 * three live rows saying one thing), so an exact-title key would score a
 * correct retrieval as a miss the first time consolidation touched the row and
 * the harness would report a recall collapse that never happened.
 *
 * Several entries list multiple acceptable fragments for exactly that reason:
 * any one of them is the right answer to the query, so recall@k asks whether
 * ANY expected fragment appears in the top k — the question an agent actually
 * cares about ("did I get told the right thing"), not which duplicate won.
 *
 * Queries are PARAPHRASES, never the title verbatim. A probe set built from
 * titles measures the lexical pass against its own input and reports ~1.0
 * recall no matter how badly semantic recall is broken — the same shape of
 * self-fulfilling fixture that let the dead vector pass survive a green suite
 * (memory-vector-recall.test.ts documents that incident).
 */
export const GROUND_TRUTH: ReadonlyArray<{ query: string; expect: readonly string[] }> = Object.freeze([
  { query: 'megatron vm vga setting that must not change', expect: ['vga MUST stay virtio', 'VM103 display config', 'VGA config drift'] },
  { query: 'which GPU is the fallback for the local LLM node', expect: ['P100 as LLM Node Fallback', 'P100 as default LLM-node fallback', 'VRAM tiers for local AI nodes'] },
  { query: 'how long should a novel chapter be', expect: ['Chapter Length', 'chapter length', 'chapter-length', 'Lived-In Chapters'] },
  { query: 'how many images per request does the user want', expect: ['One Request, One Image', 'One Request Means One Image', 'Limit Requests To One Image'] },
  { query: 'dash punctuation style the user dislikes', expect: ['em and en dashes'] },
  { query: 'context window size for sonnet 5', expect: ['Claude Sonnet 5 context window'] },
  { query: 'echo guard spec approval state', expect: ['Echo guard spec v4 approved', 'Verify Echo Guard Spec v4', 'echoFilterTierContext'] },
  { query: 'retrieval dilution spec review outcome', expect: ['Retrieval dilution spec'] },
  { query: 'is the compactor bug fixed yet', expect: ['Compactor status', 'Context Compactor Fix Status', 'compaction bug status'] },
  { query: 'arc b60 inference performance', expect: ['Arc B60 vs B580', 'Arc Pro B60 Creator', 'Arc GPU AI acceleration'] },
  { query: 'vram needed to run polystrata models', expect: ['PolyStrata model compatibility and VRAM', 'PolyStrata vs Strata Architecture and VRAM', 'PolyStrata Model Tiers'] },
  { query: 'why does the integrated graphics firmware never initialise', expect: ['why GOP never inits UHD 770', 'GLX/OpenGL requires full GOP/OVMF'] },
  { query: 'karakeep bookmarks api', expect: ['Karakeep API Access', 'Karakeep (Hoarder) API Skill', 'Karakeep Smart Lists'] },
  { query: 'how many rows in the memory defense pattern table', expect: ['pattern table is 22 rows', 'pattern table delivered', 'Memory Defense Phase 1b'] },
  { query: 'reading text out of images pipeline', expect: ['Scene Text OCR Pipeline', 'OCR Pipelines Outperform VLMs'] },
  { query: 'render a 3d scene without blender', expect: ['Pure-code 3D scene rendering', 'Code-Based 3D Scene Preference', 'CSS 3D and SVG scene rendering'] },
  { query: 'fonts not matching in generated pdf documents', expect: ['PDF font fidelity', 'Match Original Paystub Fonts'] },
  { query: 'preferred backend for generating pictures', expect: ['VoidAI Nano Banana', 'direct APIs for faster image generation', 'NanoBanana Image Generation'] },
  { query: 'jellyfin watch history on optimus', expect: ['Jellyfin UserData table is empty'] },
  { query: 'retirement account for self employment', expect: ['Solo 401(k)'] },
  { query: 'what authority does rem hold', expect: ['Rem Head Maid Authority'] },
  { query: 'defunct processes piling up on the render box', expect: ['Zombie Processes on Render Node', 'Media Workstation and Render Node Roles', 'Render Nodes from Display Outputs'] },
  { query: 'chapterhouse publishing api', expect: ['Chapterhouse API Skill'] },
  { query: 'dns changes for the nexus-1 move', expect: ['Nexus-1 migration DNS'] },
  { query: 'rule about retyping identifiers by hand', expect: ['opaque IDs'] },
  { query: 'kiss intensity level for whirling hearts', expect: ['kiss intensity calibration'] },
  { query: 'cooling adapter for the tesla cards', expect: ['Tesla GPU blower adapter'] },
]);

/**
 * Junk: 14 nonsense queries with no correct answer anywhere in the vault, so
 * ANY admitted hit is a false positive. Entry 1 is the original 2026-10-08
 * probe string that produced the 0.557-composite finding recorded in
 * config.ts; the rest extend it.
 *
 * Nonsense rather than off-topic English on purpose: an off-topic real-word
 * query ("best pasta recipe") can legitimately retrieve something, so a hit is
 * ambiguous evidence. These tokens exist nowhere in the corpus, so the
 * relevance term for every candidate is pinned at its structural minimum and
 * any admission is attributable to the baseline term alone — which is the exact
 * mechanism under test.
 */
export const JUNK_QUERIES: readonly string[] = Object.freeze([
  'zqxwv kryptonite flangle',
  'blorptrex quambly fidooshen',
  'wuzzle grimbat snorfendip',
  'xylophonic tarnglebeest',
  'frabjous nurglewomp sprocket',
  'vextrably quoonish flimdar',
  'zarthonic blemflarp',
  'crumbulous dworfinate yazzip',
  'plimtharg woofendoodle',
  'quizzlebonk thrapnel',
  'snerglewax vorbinate',
  'jibblewonk thrumbast',
  'glorptide manxibule',
  'yorbleflex drambinaut',
]);
