/* NeuroLab · Unified Office Floor
   Replaces page-para.jsx. Agents are autonomous chibi sprites living in
   role-seeded rooms. Hive events drive travel; idle behaviors fill the gaps. */

// ─── Floor geometry (logical units) ────────────────────────────────────────
const FLOOR_W = 1100;
const FLOOR_H = 490;
const CORR_Y  = 195;   // top of horizontal corridor
const CORR_H  = 55;    // corridor height
const CORR_MID = CORR_Y + CORR_H / 2; // y-center of corridor

// Default rooms. x/y/w/h in logical floor units.
const DEFAULT_ROOMS = [
  { id: 'research',    name: 'Research',    glyph: '◈', color: '#00f5d4', x: 5,   y: 5,   w: 330, h: 185, roles: ['knowledge','researcher'] },
  { id: 'command',     name: 'Command',     glyph: '★', color: '#f5d76e', x: 370, y: 5,   w: 360, h: 245, roles: ['orchestrator'] },
  { id: 'engineering', name: 'Engineering', glyph: '▣', color: '#69f0ae', x: 765, y: 5,   w: 330, h: 185, roles: ['engineering','coder','developer'] },
  { id: 'strategy',    name: 'Strategy',    glyph: '✦', color: '#b388ff', x: 5,   y: 285, w: 330, h: 200, roles: ['strategy','planner','assistant'] },
  { id: 'memory',      name: 'Memory',      glyph: '⊞', color: '#ff9fdb', x: 765, y: 285, w: 330, h: 200, roles: ['memory','archivist','vault'] },
];

// Sprite color palettes keyed by agent id (fallback if no match)
const PAL = {
  alfred:        { head: '#f5d76e', body: '#1a3357', hair: '#3a2a1a' },
  researcher:    { head: '#e8c5ff', body: '#3a1a4a', hair: '#2a1a3a' },
  coder:         { head: '#aee6ff', body: '#0d2b4a', hair: '#1a1a2a' },
  planner:       { head: '#ffd4a8', body: '#4a2a0a', hair: '#3a1f0a' },
  archivist:     { head: '#b8ffdb', body: '#0a3a1a', hair: '#1a2a1a' },
};
const palFor = id => PAL[id] || { head: '#c0ccd8', body: '#1a2a3a', hair: '#222' };

// Agent keyword → room id mapping for auto-seeding
const ROLE_ROOM_MAP = [
  { keywords: ['orchestrator'],           roomId: 'command'     },
  { keywords: ['knowledge','research'],   roomId: 'research'    },
  { keywords: ['code','coder','engineer','bash'], roomId: 'engineering' },
  { keywords: ['plan','strategy','schedule'],    roomId: 'strategy'    },
  { keywords: ['memory','archive','vault'],       roomId: 'memory'      },
];

function seedAgentRoom(agent) {
  const haystack = [agent.role, agent.name, ...(agent.caps ?? agent.capabilities ?? [])].join(' ').toLowerCase();
  for (const { keywords, roomId } of ROLE_ROOM_MAP) {
    if (keywords.some(k => haystack.includes(k))) return roomId;
  }
  return 'command'; // fallback: unassigned agents float in command
}

// ─── Utility: room door position (where agents exit to corridor) ────────────
function roomDoor(room) {
  if (room.y < CORR_Y) {
    return { x: room.x + room.w / 2, y: room.y + room.h }; // bottom door
  }
  return { x: room.x + room.w / 2, y: room.y }; // top door
}

// Walk path as array of {x,y} waypoints through corridor
function walkPath(fromRoom, toRoom) {
  if (fromRoom.id === toRoom.id) return [];
  const a = roomDoor(fromRoom);
  const b = roomDoor(toRoom);
  return [
    a,
    { x: a.x, y: CORR_MID },
    { x: b.x, y: CORR_MID },
    b,
    { x: toRoom.x + toRoom.w / 2, y: toRoom.y + toRoom.h / 2 + 20 }, // TODO: replace with per-desk anchor in Task 4
  ];
}

// ─── Main component ─────────────────────────────────────────────────────────
const NeuroLab = () => {
  return (
    <div style={{ padding: 16 }}>
      <PageHeader
        title="NeuroLab"
        subtitle="// hive mind office · agents live here"
      />
      <div className="mono muted" style={{ padding: 32, textAlign: 'center' }}>
        // scaffolding — building floor next
      </div>
    </div>
  );
};

window.NeuroLab = NeuroLab;
