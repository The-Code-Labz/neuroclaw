/* Agents (CORE) — merged parent for Agents · Comms (v3 §1).
 * Sub-views statically imported so they bundle into this chunk (§3.4).
 *
 * Hive Mind MOVED OUT to Mission Control → Agent Activity, where it is the
 * Timeline lens beside the NeuroLab floor it shares a dataset with. It had
 * been mounted in TWO parents simultaneously — here and tasks/hivemind — so
 * the same event log appeared under two different nav groups with no
 * indication they were the same screen. `#agents/hivemind` is redirected in
 * app.jsx rather than left to fall through to the Agents roster. */
import './page-agents.jsx';
import './page-comms.jsx';

const AgentsHub = () => (
  <SubTabs pageId="agents" tabs={[
    { id: 'agents',   label: 'Agents',    render: () => <Agents/> },
    { id: 'comms',    label: 'Comms',     render: () => <Comms/> },
  ]}/>
);

window.AgentsHub = AgentsHub;
