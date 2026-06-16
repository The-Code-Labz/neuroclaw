/* Mission Control (CORE) — merged parent for Tasks · Automation (v3 §1).
 * Sub-views statically imported so they bundle into this chunk (§3.4). */
import './page-tasks.jsx';
import './page-automation.jsx';

const TasksHub = () => (
  <SubTabs pageId="tasks" tabs={[
    { id: 'tasks',      label: 'Tasks',      render: () => <Tasks/> },
    { id: 'automation', label: 'Automation', render: () => <Automation/> },
  ]}/>
);

window.TasksHub = TasksHub;
