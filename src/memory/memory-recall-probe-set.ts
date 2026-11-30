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
export const PROBE_SET_VERSION = '2026-11-27.2';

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
 *
 * TIERS. `tier: 'v1'` is the original 2026-10-28 curation; `tier: 'v2'` was
 * added 2026-11-27 to take the set from 27 queries to 61. They are reported
 * SEPARATELY by the harness and must not be read as one number, because the
 * two strata are not equally hard — see the leak note below.
 *
 * QUERY/ANSWER TOKEN LEAK. The spec's anti-leak rule ("queries are paraphrases,
 * never the title verbatim") was enforced only as an exact-equality assertion,
 * which is far too weak: measured against the live corpus, 10 of the 27 v1
 * queries share >0.34 token Jaccard with the title they are supposed to
 * retrieve, two of them 0.833 ("how many rows in the memory defense pattern
 * table" vs "Memory defense pattern table is 22 rows, not 21"). Those probes
 * partly measure the lexical pass against its own input, so v1 recall is
 * OPTIMISTIC. v2 is held to a measured bound (max 0.400, median 0.125) by the
 * assertion in memory-retrieval-dilution.test.ts §8, so v2 recall is the
 * harder and more honest number. v1 is grandfathered rather than rewritten so
 * that every result recorded against `2026-10-28.1` stays comparable.
 */
export const GROUND_TRUTH: ReadonlyArray<{ query: string; expect: readonly string[]; tier: 'v1' | 'v2' }> = Object.freeze([
  { tier: 'v1', query: 'megatron vm vga setting that must not change', expect: ['vga MUST stay virtio', 'VM103 display config', 'VGA config drift'] },
  { tier: 'v1', query: 'which GPU is the fallback for the local LLM node', expect: ['P100 as LLM Node Fallback', 'P100 as default LLM-node fallback', 'VRAM tiers for local AI nodes'] },
  { tier: 'v1', query: 'how long should a novel chapter be', expect: ['Chapter Length', 'chapter length', 'chapter-length', 'Lived-In Chapters'] },
  { tier: 'v1', query: 'how many images per request does the user want', expect: ['One Request, One Image', 'One Request Means One Image', 'Limit Requests To One Image'] },
  { tier: 'v1', query: 'dash punctuation style the user dislikes', expect: ['em and en dashes'] },
  { tier: 'v1', query: 'context window size for sonnet 5', expect: ['Claude Sonnet 5 context window'] },
  { tier: 'v1', query: 'echo guard spec approval state', expect: ['Echo guard spec v4 approved', 'Verify Echo Guard Spec v4', 'echoFilterTierContext'] },
  { tier: 'v1', query: 'retrieval dilution spec review outcome', expect: ['Retrieval dilution spec'] },
  { tier: 'v1', query: 'is the compactor bug fixed yet', expect: ['Compactor status', 'Context Compactor Fix Status', 'compaction bug status'] },
  { tier: 'v1', query: 'arc b60 inference performance', expect: ['Arc B60 vs B580', 'Arc Pro B60 Creator', 'Arc GPU AI acceleration'] },
  { tier: 'v1', query: 'vram needed to run polystrata models', expect: ['PolyStrata model compatibility and VRAM', 'PolyStrata vs Strata Architecture and VRAM', 'PolyStrata Model Tiers'] },
  { tier: 'v1', query: 'why does the integrated graphics firmware never initialise', expect: ['why GOP never inits UHD 770', 'GLX/OpenGL requires full GOP/OVMF'] },
  { tier: 'v1', query: 'karakeep bookmarks api', expect: ['Karakeep API Access', 'Karakeep (Hoarder) API Skill', 'Karakeep Smart Lists'] },
  { tier: 'v1', query: 'how many rows in the memory defense pattern table', expect: ['pattern table is 22 rows', 'pattern table delivered', 'Memory Defense Phase 1b'] },
  { tier: 'v1', query: 'reading text out of images pipeline', expect: ['Scene Text OCR Pipeline', 'OCR Pipelines Outperform VLMs'] },
  { tier: 'v1', query: 'render a 3d scene without blender', expect: ['Pure-code 3D scene rendering', 'Code-Based 3D Scene Preference', 'CSS 3D and SVG scene rendering'] },
  { tier: 'v1', query: 'fonts not matching in generated pdf documents', expect: ['PDF font fidelity', 'Match Original Paystub Fonts'] },
  { tier: 'v1', query: 'preferred backend for generating pictures', expect: ['VoidAI Nano Banana', 'direct APIs for faster image generation', 'NanoBanana Image Generation'] },
  { tier: 'v1', query: 'jellyfin watch history on optimus', expect: ['Jellyfin UserData table is empty'] },
  { tier: 'v1', query: 'retirement account for self employment', expect: ['Solo 401(k)'] },
  // 'Rem Head Maid Authority' no longer exists as a title: dream-cycle
  // consolidation rewrote the row to 'Apply the Alfred / Head Maid split'
  // sometime before 2026-11-27, so this probe scored a GUARANTEED MISS — a
  // permanent -3.7 points of v1 recall that looked like retrieval error. The
  // file header predicted exactly this rot; nothing enforced it. The §8
  // answerability assertion now does. Both fragments are kept so the probe
  // survives the next rename in either direction.
  { tier: 'v1', query: 'what authority does rem hold', expect: ['Rem Head Maid Authority', 'Head Maid'] },
  { tier: 'v1', query: 'defunct processes piling up on the render box', expect: ['Zombie Processes on Render Node', 'Media Workstation and Render Node Roles', 'Render Nodes from Display Outputs'] },
  { tier: 'v1', query: 'chapterhouse publishing api', expect: ['Chapterhouse API Skill'] },
  { tier: 'v1', query: 'dns changes for the nexus-1 move', expect: ['Nexus-1 migration DNS'] },
  { tier: 'v1', query: 'rule about retyping identifiers by hand', expect: ['opaque IDs'] },
  { tier: 'v1', query: 'kiss intensity level for whirling hearts', expect: ['kiss intensity calibration'] },
  { tier: 'v1', query: 'cooling adapter for the tesla cards', expect: ['Tesla GPU blower adapter'] },

  // ── tier v2 — added 2026-11-27 ───────────────────────────────────────────
  // Curated from a 200-row deterministic sample of the live corpus, then held
  // to the token-overlap bound in §8. Deliberately drawn from the same agent-
  // workflow distribution as v1 (infra, retrieval, build hygiene, roster) so
  // the widening adds statistical power rather than changing the subject.
  { tier: 'v2', query: 'can two agents safely compile in the same checkout at once', expect: ['unsafe scratch space'] },
  { tier: 'v2', query: "what is the user's actual first name", expect: ['User identity'] },
  { tier: 'v2', query: 'how large should a chunk be before posting to discord', expect: ['message limit'] },
  { tier: 'v2', query: 'why did the printed hose snap at the bend', expect: ['orienting flat'] },
  { tier: 'v2', query: 'which speech recognition model was chosen for the cpu streaming setup', expect: ['Nemotron streaming ASR'] },
  { tier: 'v2', query: 'how is the 9b gate model exposed on the network', expect: ['gate model proxy architecture'] },
  { tier: 'v2', query: 'why did my remote session die when I killed the test process', expect: ['pkill -f'] },
  { tier: 'v2', query: 'which python library do we use for code-driven cad', expect: ['build123d is a Python parametric CAD'] },
  { tier: 'v2', query: 'is anon blocked before row level security even applies', expect: ['schema USAGE'] },
  { tier: 'v2', query: 'security risk from the net schema grant', expect: ['egress paths'] },
  { tier: 'v2', query: 'where is blender allowed to run', expect: ['Blender hosting rules'] },
  { tier: 'v2', query: 'is a successful nginx reload proof the new frontend shipped', expect: ['Verify deployed assets'] },
  { tier: 'v2', query: 'how should I measure how many simultaneous requests the service handles', expect: ['concurrency sweep'] },
  { tier: 'v2', query: 'does a tool call prove everything in the reply was true', expect: ['does not validate individual claims'] },
  { tier: 'v2', query: 'what to do when package.json and the lockfile disagree', expect: ['package-lock reproducibility'] },
  { tier: 'v2', query: 'do the dream cycle max settings limit model calls', expect: ['caps bound deletions'] },
  { tier: 'v2', query: 'what must the archived record contain before a memory row is removed', expect: ['Archive-for-delete'] },
  { tier: 'v2', query: 'why was raiden ei picked for the mature counsel role', expect: ['Raiden Ei selected over Rumia'] },
  { tier: 'v2', query: 'which factor matters more than a discrete card for remote desktop quality', expect: ['RustDesk quality'] },
  { tier: 'v2', query: 'did turning off word level timestamps speed up transcription', expect: ['word timestamps did not remove alignment'] },
  { tier: 'v2', query: 'how far back can the transform recover rows', expect: ['Recovery guarantees are inversely proportional'] },
  { tier: 'v2', query: 'what framing should I send first when probing the blender socket addon', expect: ["addon's own framing"] },
  { tier: 'v2', query: 'how do I confirm the service is actually running the file I changed', expect: ['runtime consumes the artifact'] },
  { tier: 'v2', query: 'which embedding helper applies to memory rows', expect: ['Validate the embedding space'] },
  { tier: 'v2', query: 'can the local embedder be used with the hosted vector store', expect: ['Local embedding model now works'] },
  { tier: 'v2', query: 'why pick the extra 3060 over a 1070', expect: ['Bumblebee 3060'] },
  { tier: 'v2', query: 'how should fog distance relate to maximum zoom', expect: ['fog synchronized with the usable zoom'] },
  { tier: 'v2', query: 'how does the forge map handle two finger gestures', expect: ['Forge Map Camera Pan'] },
  { tier: 'v2', query: 'how much better is a purpose-trained search model than a standard one', expect: ['Search model training'] },
  { tier: 'v2', query: 'how do I prove a gate fix worked using markers', expect: ['marker diff'] },
  { tier: 'v2', query: 'what was defective about the proposed lexical matcher fix', expect: ['lexical matcher scoring'] },
  { tier: 'v2', query: 'git refused access to the repo directory, what was the cause', expect: ['Fixed git ownership'] },
  { tier: 'v2', query: 'how do I pick between two repos when the remote looks wrong', expect: ['mispointed git remote'] },
  { tier: 'v2', query: 'should I build artifacts from the live checkout', expect: ['clean worktree'] },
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
  // ── extended 2026-11-27 alongside ground-truth tier v2 ───────────────────
  // The junk arm is the precision denominator, so it has to grow with the
  // recall numerator or a one-line admission keeps moving the rate by 7 points.
  'splunderwick vobbenstraw',
  'quinthable morgrindle',
  'fenstrapple wobblequist',
  'drazzleheim punkworth',
  'vimbleslot yarquandy',
  'throckmorbid gleebnest',
  'squanderfex nibblorp',
  'velmthorpe quibbanda',
  'grindlewass tropenfix',
  'nabberwonk slithquave',
  'crenthallow fuzzbinder',
  'yampersnoot vexilgrub',
  'blundertash kreepwold',
  'morvendack splinquay',
  'twizzlefarn gorbendit',
  'pandrexil womblethatch',
]);
