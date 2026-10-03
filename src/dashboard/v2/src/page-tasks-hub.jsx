/* Mission Control (CORE) — merged parent for Tasks · Automation · Discipline ·
 * Agent Activity (v3 §1). Sub-views statically imported so they bundle into
 * this chunk (§3.4).
 *
 * `hivemind` is no longer its own tab: it is the Timeline lens inside Agent
 * Activity, which also hosts the NeuroLab floor relocated from Studio. The two
 * were always one dataset read two ways — spatial and chronological — and
 * splitting them across two nav groups left the floor sitting among creative
 * tools while the event log it shares its data with sat here.
 *
 * The retired `#tasks/hivemind` deep link is aliased, not dropped. */
import './page-tasks.jsx';
import './page-automation.jsx';
import './page-tasks-discipline.jsx';
import './page-agent-activity.jsx';

const TasksHub = () => (
  <SubTabs
    pageId="tasks"
    aliases={{ hivemind: 'activity' }}
    tabs={[
      { id: 'tasks',      label: 'Tasks',          render: () => <Tasks/> },
      { id: 'automation', label: 'Automation',     render: () => <Automation/> },
      { id: 'discipline', label: 'Discipline',     render: () => <BoardDiscipline/> },
      { id: 'activity',   label: 'Agent Activity', render: () => <AgentActivity/> },
    ]}
  />
);

window.TasksHub = TasksHub;
