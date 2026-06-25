/* Memory (MIND) — merged parent for Memory · Vault · Dream (v3 §1).
 * Sub-views statically imported so they bundle into this chunk (§3.4). */
import './page-memory.jsx';
import './page-vault.jsx';
import './page-dream.jsx';
import './page-rag-docs.jsx';

const MemoryHub = () => (
  <SubTabs pageId="memory" tabs={[
    { id: 'memory', label: 'Memory', render: () => <Memory/> },
    { id: 'vault',  label: 'Vault',  render: () => <Vault/> },
    { id: 'rag-docs', label: 'RAG Docs', render: () => <RAGDocs/> },
    { id: 'dream',  label: 'Dream Cycle', render: () => <Dream/> },
  ]}/>
);

window.MemoryHub = MemoryHub;
