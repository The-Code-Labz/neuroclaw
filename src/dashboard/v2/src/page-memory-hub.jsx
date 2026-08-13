/* Memory (MIND) — merged parent for Memory · RAG Docs · Dream (v3 §1).
 * Memory + RAG are Supabase pgvector-backed; the legacy Obsidian Vault is cut.
 * Sub-views statically imported so they bundle into this chunk (§3.4). */
import './page-memory.jsx';
import './page-dream.jsx';
import './page-rag-docs.jsx';
import './page-notebooks.jsx';
import './page-library.jsx';

// Order is raw -> synthesized: agent memory, then the permanent verbatim doc
// store (Library), then the two RAG surfaces over documents, then Dream.
// Library sits BESIDE Notebooks on purpose: they are different systems for the
// same files (exact text vs lossy vector answers) and reading well together is
// how that distinction stays legible.
const MemoryHub = () => (
  <SubTabs pageId="memory" tabs={[
    { id: 'memory', label: 'Memory', render: () => <Memory/> },
    { id: 'library', label: 'Library', render: () => <Library/> },
    { id: 'rag-docs', label: 'RAG Docs', render: () => <RAGDocs/> },
    { id: 'notebooks', label: 'Notebooks', render: () => <Notebooks/> },
    { id: 'dream',  label: 'Dream Cycle', render: () => <Dream/> },
  ]}/>
);

window.MemoryHub = MemoryHub;
