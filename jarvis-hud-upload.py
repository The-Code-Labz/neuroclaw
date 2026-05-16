#!/usr/bin/env python3
"""Upload enhanced JARVIS HUD to Forge project 17"""
import sys, json, urllib.request, urllib.error

BASE = "https://forge-backend.neurolearninglabs.com"

def req(method, path, token=None, body=None):
    data = json.dumps(body).encode() if body else None
    headers = {"Content-Type": "application/json"}
    if token: headers["Authorization"] = f"Bearer {token}"
    r = urllib.request.Request(f"{BASE}{path}", data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(r) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())

s, body = req("POST", "/auth/login", body={"email":"oracle@neurolearninglabs.com","password":"OracleForge2026!"})
token = body.get("access_token") or body.get("token")
if not token:
    print(f"Login failed: {s} {body}"); sys.exit(1)
print("✓ Logged in")

INDEX_HTML = """<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>J.A.R.V.I.S. — Holographic Interface</title>
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://fonts.googleapis.com/css2?family=Orbitron:wght@400;600;700;900&family=Share+Tech+Mono&family=Rajdhani:wght@300;400;500;600&display=swap" rel="stylesheet">
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.jsx"></script>
  </body>
</html>"""

MAIN_JSX = """import React from 'react'
import ReactDOM from 'react-dom/client'
import './index.css'
import App from './App'

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)"""

INDEX_CSS = """*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
html, body, #root { width: 100vw; height: 100vh; overflow: hidden; }
body {
  background: #020810;
  color: #00d4ff;
  font-family: 'Rajdhani', 'Share Tech Mono', monospace;
  -webkit-font-smoothing: antialiased;
}
::-webkit-scrollbar { width: 2px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: rgba(0,212,255,0.2); border-radius: 2px; }"""

APP_JSX = """import React, { useState, useEffect, useRef, useCallback } from 'react'
import './App.css'

function ArcReactor({ scanning = false }) {
  return (
    <div className="arc-reactor">
      <svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <filter id="glow" x="-50%" y="-50%" width="200%" height="200%">
            <feGaussianBlur stdDeviation="3.5" result="coloredBlur"/>
            <feMerge><feMergeNode in="coloredBlur"/><feMergeNode in="SourceGraphic"/></feMerge>
          </filter>
          <filter id="strongGlow" x="-100%" y="-100%" width="300%" height="300%">
            <feGaussianBlur stdDeviation="7" result="coloredBlur"/>
            <feMerge><feMergeNode in="coloredBlur"/><feMergeNode in="SourceGraphic"/></feMerge>
          </filter>
          <radialGradient id="coreGrad" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0.95"/>
            <stop offset="45%" stopColor="#00ffff" stopOpacity="0.85"/>
            <stop offset="100%" stopColor="#0044aa" stopOpacity="0.08"/>
          </radialGradient>
        </defs>
        <circle cx="100" cy="100" r="95" fill="none" stroke="rgba(0,212,255,0.1)" strokeWidth="0.5"/>
        {Array.from({length: 60}, (_, i) => {
          const angle = i * 6 * Math.PI / 180
          const long = i % 5 === 0
          const r1 = long ? 89 : 92
          return <line key={i}
            x1={100 + r1 * Math.cos(angle)} y1={100 + r1 * Math.sin(angle)}
            x2={100 + 95 * Math.cos(angle)} y2={100 + 95 * Math.sin(angle)}
            stroke={`rgba(0,212,255,${long ? 0.5 : 0.15})`}
            strokeWidth={long ? 1.5 : 0.5}
          />
        })}
        <circle cx="100" cy="100" r="80" fill="none" stroke="rgba(0,212,255,0.3)" strokeWidth="1.5" strokeDasharray="14 8 4 8" className="ring-r1"/>
        <circle cx="100" cy="100" r="66" fill="none" stroke="rgba(0,200,255,0.55)" strokeWidth="2" strokeDasharray="10 5" className="ring-r2"/>
        <circle cx="100" cy="100" r="52" fill="none" stroke="rgba(0,230,255,0.6)" strokeWidth="1.5" strokeDasharray="6 3" className="ring-r3"/>
        {[0,45,90,135,180,225,270,315].map((angle, i) => {
          const rad = angle * Math.PI / 180
          return <g key={i}>
            <line x1={100+38*Math.cos(rad)} y1={100+38*Math.sin(rad)} x2={100+54*Math.cos(rad)} y2={100+54*Math.sin(rad)} stroke="rgba(0,212,255,0.9)" strokeWidth="2" filter="url(#glow)"/>
            <circle cx={100+57*Math.cos(rad)} cy={100+57*Math.sin(rad)} r="2.5" fill="rgba(0,212,255,0.7)"/>
          </g>
        })}
        <polygon points="100,68 128,120 72,120" fill="rgba(0,212,255,0.06)" stroke="rgba(0,212,255,0.85)" strokeWidth="1.5" className="tri" filter="url(#glow)"/>
        {Array.from({length: 6}, (_, i) => {
          const a1 = (i * 60) * Math.PI / 180
          const a2 = ((i+1) * 60) * Math.PI / 180
          return <line key={i} x1={100+30*Math.cos(a1)} y1={100+30*Math.sin(a1)} x2={100+30*Math.cos(a2)} y2={100+30*Math.sin(a2)} stroke="rgba(0,212,255,0.3)" strokeWidth="0.8"/>
        })}
        <circle cx="100" cy="100" r="28" fill="rgba(0,20,50,0.95)"/>
        <circle cx="100" cy="100" r="24" fill="url(#coreGrad)" filter="url(#strongGlow)" className="core"/>
        <circle cx="100" cy="100" r="15" fill="rgba(0,212,255,0.35)" className="core-mid"/>
        <circle cx="100" cy="100" r="8" fill="rgba(150,240,255,0.9)" className="core-hot"/>
        <circle cx="100" cy="100" r="3.5" fill="#ffffff" className="core-pulse"/>
      </svg>
    </div>
  )
}

function Radar() {
  const canvasRef = useRef(null)
  const blipsRef = useRef(Array.from({length: 6}, () => ({
    angle: Math.random() * Math.PI * 2,
    dist: Math.random() * 0.65 + 0.2,
    alpha: 0, lastSeen: -9999,
    size: Math.random() * 2 + 1.5,
  })))
  useEffect(() => {
    const canvas = canvasRef.current
    const ctx = canvas.getContext('2d')
    const SIZE = 160
    canvas.width = canvas.height = SIZE
    const CX = SIZE/2, CY = SIZE/2, R = SIZE/2 - 6
    let raf
    const draw = (ts) => {
      ctx.clearRect(0, 0, SIZE, SIZE)
      const sweep = (ts * 0.001) % (Math.PI * 2)
      ctx.beginPath(); ctx.arc(CX, CY, R, 0, Math.PI*2)
      ctx.fillStyle = 'rgba(0,4,14,0.92)'; ctx.fill()
      ;[0.25, 0.5, 0.75, 1].forEach(f => {
        ctx.beginPath(); ctx.arc(CX, CY, R*f, 0, Math.PI*2)
        ctx.strokeStyle = `rgba(0,212,255,${f===1?0.5:0.12})`
        ctx.lineWidth = f===1?1.5:0.6; ctx.stroke()
      })
      ctx.strokeStyle = 'rgba(0,212,255,0.1)'; ctx.lineWidth = 0.5
      ctx.beginPath(); ctx.moveTo(CX-R,CY); ctx.lineTo(CX+R,CY); ctx.stroke()
      ctx.beginPath(); ctx.moveTo(CX,CY-R); ctx.lineTo(CX,CY+R); ctx.stroke()
      const trailLen = Math.PI * 0.55
      for (let i = 0; i < 25; i++) {
        const startA = sweep - (i/25)*trailLen
        const endA = sweep - ((i+1)/25)*trailLen
        const alpha = (1 - i/25) * 0.18
        ctx.beginPath(); ctx.moveTo(CX, CY)
        ctx.arc(CX, CY, R-2, startA, endA, true)
        ctx.closePath()
        ctx.fillStyle = `rgba(0,255,170,${alpha})`; ctx.fill()
      }
      ctx.beginPath(); ctx.moveTo(CX, CY)
      ctx.lineTo(CX+(R-2)*Math.cos(sweep), CY+(R-2)*Math.sin(sweep))
      ctx.strokeStyle = 'rgba(0,255,180,0.9)'; ctx.lineWidth = 1.5; ctx.stroke()
      blipsRef.current.forEach(b => {
        const bx = CX + R*b.dist*Math.cos(b.angle)
        const by = CY + R*b.dist*Math.sin(b.angle)
        const diff = ((sweep - b.angle) % (Math.PI*2) + Math.PI*2) % (Math.PI*2)
        if (diff < 0.12) { b.alpha = 1; b.lastSeen = ts }
        const age = (ts - b.lastSeen) / 2800
        const a = Math.max(0, 1 - age)
        if (a > 0.01) {
          ctx.beginPath(); ctx.arc(bx, by, b.size, 0, Math.PI*2)
          ctx.fillStyle = `rgba(0,255,130,${a})`; ctx.fill()
          ctx.beginPath(); ctx.arc(bx, by, b.size+4, 0, Math.PI*2)
          ctx.fillStyle = `rgba(0,255,130,${a*0.2})`; ctx.fill()
        }
      })
      ctx.beginPath(); ctx.arc(CX, CY, 3, 0, Math.PI*2)
      ctx.fillStyle = 'rgba(0,212,255,0.9)'; ctx.fill()
      raf = requestAnimationFrame(draw)
    }
    raf = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(raf)
  }, [])
  return <canvas ref={canvasRef} className="radar-canvas" width={160} height={160}/>
}

function ParticleField() {
  const canvasRef = useRef(null)
  useEffect(() => {
    const canvas = canvasRef.current
    const ctx = canvas.getContext('2d')
    const resize = () => { canvas.width = window.innerWidth; canvas.height = window.innerHeight }
    resize()
    const pts = Array.from({length: 60}, () => ({
      x: Math.random()*window.innerWidth, y: Math.random()*window.innerHeight,
      vx: (Math.random()-0.5)*0.3, vy: (Math.random()-0.5)*0.3,
      s: Math.random()*1.5+0.3, o: Math.random()*0.3+0.05,
      ph: Math.random()*Math.PI*2,
    }))
    let raf
    const draw = () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      pts.forEach(p => {
        p.x = (p.x+p.vx+canvas.width)%canvas.width
        p.y = (p.y+p.vy+canvas.height)%canvas.height
        p.ph += 0.015
        const a = p.o*(0.5+0.5*Math.sin(p.ph))
        ctx.beginPath(); ctx.arc(p.x,p.y,p.s,0,Math.PI*2)
        ctx.fillStyle = `rgba(0,212,255,${a})`; ctx.fill()
      })
      for (let i=0;i<pts.length;i++) for (let j=i+1;j<pts.length;j++) {
        const d = Math.hypot(pts[i].x-pts[j].x,pts[i].y-pts[j].y)
        if (d<130) {
          ctx.beginPath(); ctx.moveTo(pts[i].x,pts[i].y); ctx.lineTo(pts[j].x,pts[j].y)
          ctx.strokeStyle=`rgba(0,212,255,${0.05*(1-d/130)})`; ctx.lineWidth=0.5; ctx.stroke()
        }
      }
      raf = requestAnimationFrame(draw)
    }
    draw()
    window.addEventListener('resize', resize)
    return () => { cancelAnimationFrame(raf); window.removeEventListener('resize', resize) }
  }, [])
  return <canvas ref={canvasRef} className="particle-canvas"/>
}

function Metric({ label, value, unit, pct, color='#00d4ff', warning=false, critical=false }) {
  const c = critical?'#ff3333':warning?'#ffaa00':color
  return (
    <div className="metric">
      <div className="metric-head">
        <span className="metric-label">{label}</span>
        <span className="metric-val" style={{color:c}}>
          {typeof value==='number'?value.toFixed(0):value}
          <span className="metric-unit">{unit}</span>
        </span>
      </div>
      <div className="metric-bar">
        <div className="metric-fill" style={{width:`${Math.min(100,pct)}%`,background:c,boxShadow:`0 0 8px ${c}60`}}/>
      </div>
    </div>
  )
}

function DefenseSystems({ shieldActive, weaponsArmed }) {
  const systems = [
    { name:'REPULSOR', status:'READY', color:'#00d4ff' },
    { name:'SHIELD', status:shieldActive?'ACTIVE':'STANDBY', color:shieldActive?'#00ffaa':'#ffaa00' },
    { name:'UNIBEAM', status:weaponsArmed?'ARMED':'SAFE', color:weaponsArmed?'#ff4444':'#00d4ff' },
    { name:'RADAR', status:'TRACKING', color:'#00ffaa' },
  ]
  return (
    <div className="defense-sys">
      <div className="section-title">DEFENSE SYSTEMS</div>
      {systems.map(s => (
        <div key={s.name} className="def-row">
          <span className="def-name">{s.name}</span>
          <span className="def-dot" style={{color:s.color}}>◆</span>
          <span className="def-status" style={{color:s.color}}>{s.status}</span>
        </div>
      ))}
    </div>
  )
}

function EventLog({ events }) {
  const ref = useRef(null)
  useEffect(() => { if(ref.current) ref.current.scrollTop = ref.current.scrollHeight }, [events])
  const dotColor = { ok:'#00ffaa', warn:'#ffaa00', crit:'#ff4444', info:'#00d4ff' }
  return (
    <div className="event-log">
      <div className="section-title">SYSTEM EVENT STREAM</div>
      <div className="log-scroll" ref={ref}>
        {events.map((e,i) => (
          <div key={i} className={`log-row log-${e.t}`}>
            <span className="log-ts">{e.ts}</span>
            <span className="log-dot" style={{color:dotColor[e.t]||'#00d4ff'}}>◆</span>
            <span className="log-txt">{e.msg}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

function ThreatLevel({ level }) {
  const levels = ['MINIMAL','LOW','MODERATE','ELEVATED','HIGH','CRITICAL']
  const colors = ['#00ffaa','#44ff88','#aaff00','#ffdd00','#ff8800','#ff2222']
  const idx = Math.max(0, levels.indexOf(level))
  return (
    <div className="threat-level">
      <div className="section-title" style={{marginBottom:'8px'}}>THREAT</div>
      <div className="threat-label" style={{color:colors[idx]}}>{level}</div>
      <div className="threat-bars">
        {levels.map((l,i) => (
          <div key={l} className="threat-bar-seg" style={{
            background: i<=idx?colors[i]:'rgba(0,212,255,0.07)',
            boxShadow: i<=idx?`0 0 5px ${colors[i]}80`:'none',
          }}/>
        ))}
      </div>
    </div>
  )
}

function CommandConsole({ onCmd }) {
  const [val, setVal] = useState('')
  const [hist, setHist] = useState([
    {t:'sys', text:'J.A.R.V.I.S. v3.1 — Holographic Interface Online.'},
    {t:'sys', text:'All systems nominal. Type "help" for commands.'},
  ])
  const [histIdx, setHistIdx] = useState(-1)
  const [cmdHist, setCmdHist] = useState([])
  const ref = useRef(null)
  const inp = useRef(null)
  useEffect(() => { if(ref.current) ref.current.scrollTop = ref.current.scrollHeight }, [hist])
  const CMDS = {
    help: () => 'Commands: status · scan · power · diagnostics · shield · engage · disengage · lock · unlock · reboot · time · clear',
    status: () => 'All systems nominal. Arc reactor: 94.3%. Perimeter: CLEAR. Neural link: STABLE.',
    power: () => 'Arc reactor: 3.2 GW | Efficiency: 94.7% | Temperature: 4,200K | Mode: SUSTAINED',
    diagnostics: () => '[CPU OK] [MEMORY OK] [NETWORK OK] [SENSORS OK] [REACTOR STABLE]',
    lock: () => 'Perimeter lock engaged. All external access restricted.',
    unlock: () => 'Perimeter lock released. Standard access restored.',
    time: () => `UTC: ${new Date().toUTCString()} | Local: ${new Date().toLocaleString()}`,
  }
  const submit = (e) => {
    e.preventDefault()
    if (!val.trim()) return
    const cmd = val.trim().toLowerCase()
    setHist(h => [...h, {t:'in', text:`› ${val}`}])
    setCmdHist(h => [val,...h.slice(0,49)])
    setHistIdx(-1); setVal('')
    if (cmd==='clear') { setHist([{t:'sys', text:'Console cleared.'}]); return }
    onCmd(cmd)
    const fn = CMDS[cmd]
    const res = fn ? fn() : `Unknown: "${cmd}". Try "help".`
    if (res) setTimeout(() => setHist(h => [...h, {t:'res', text:res}]), 80)
  }
  const handleKey = (e) => {
    if (e.key==='ArrowUp') { e.preventDefault(); const n=Math.min(histIdx+1,cmdHist.length-1); setHistIdx(n); setVal(cmdHist[n]||'') }
    else if (e.key==='ArrowDown') { e.preventDefault(); const n=Math.max(histIdx-1,-1); setHistIdx(n); setVal(n===-1?'':cmdHist[n]) }
  }
  return (
    <div className="console-wrap" onClick={() => inp.current?.focus()}>
      <div className="section-title">COMMAND INTERFACE</div>
      <div className="console-hist" ref={ref}>
        {hist.map((h,i) => <div key={i} className={`c-line c-${h.t}`}>{h.text}</div>)}
      </div>
      <form onSubmit={submit} className="c-form">
        <span className="c-prompt">›</span>
        <input ref={inp} className="c-input" value={val} onChange={e=>setVal(e.target.value)} onKeyDown={handleKey} placeholder="enter command..." autoFocus spellCheck={false} autoComplete="off"/>
      </form>
    </div>
  )
}

export default function App() {
  const [now, setNow] = useState(new Date())
  const [scanning, setScanning] = useState(false)
  const [shieldActive, setShieldActive] = useState(false)
  const [weaponsArmed, setWeaponsArmed] = useState(false)
  const [sys, setSys] = useState({cpu:23,mem:61,net:48,pwr:94,temp:42})
  const [events, setEvents] = useState([
    {ts:'00:00:01',msg:'System boot complete',t:'ok'},
    {ts:'00:00:02',msg:'Arc reactor online — 3.2 GW',t:'ok'},
    {ts:'00:00:03',msg:'All sensors nominal',t:'ok'},
    {ts:'00:00:04',msg:'Neural link established',t:'info'},
    {ts:'00:00:05',msg:'Threat assessment: MINIMAL',t:'ok'},
    {ts:'00:00:06',msg:'Holographic interface ready',t:'ok'},
  ])
  const addEvent = useCallback((msg,t='info') => {
    const ts = new Date().toLocaleTimeString('en-US',{hour12:false})
    setEvents(ev => [...ev.slice(-80),{ts,msg,t}])
  },[])
  useEffect(()=>{ const id=setInterval(()=>setNow(new Date()),1000); return()=>clearInterval(id) },[])
  useEffect(()=>{
    const id=setInterval(()=>setSys(s=>({
      cpu:Math.max(5,Math.min(95,s.cpu+(Math.random()-0.5)*8)),
      mem:Math.max(30,Math.min(88,s.mem+(Math.random()-0.5)*2.5)),
      net:Math.max(2,Math.min(99,s.net+(Math.random()-0.5)*12)),
      pwr:Math.max(89,Math.min(99,s.pwr+(Math.random()-0.5)*1.2)),
      temp:Math.max(38,Math.min(65,s.temp+(Math.random()-0.5)*1.5)),
    })),1600); return()=>clearInterval(id)
  },[])
  useEffect(()=>{
    const pool=[
      ['Network packet received','info'],['Perimeter check: clear','ok'],
      ['Encrypting data stream','info'],['Signal amplified','ok'],
      ['Anomaly detected — resolved','warn'],['Reactor efficiency: optimal','ok'],
      ['Memory cache cleared','info'],['External probe blocked','warn'],
      ['Satellite uplink: stable','ok'],['Thermal scan: normal','info'],
      ['Neural sync: 98.4%','ok'],['Biometric confirmed','ok'],
      ['Comm relay active','info'],['Quantum cipher cycle','info'],
    ]
    const id=setInterval(()=>{
      const [msg,t]=pool[Math.floor(Math.random()*pool.length)]
      addEvent(msg,t)
    },3000); return()=>clearInterval(id)
  },[addEvent])
  const handleCmd = useCallback((cmd)=>{
    if(cmd==='scan'){
      setScanning(true); addEvent('Full environment scan initiated','info')
      setTimeout(()=>{setScanning(false); addEvent('Scan complete — area secure','ok')},4000)
    } else if(cmd==='shield'){
      setShieldActive(v=>{const n=!v; addEvent(`Shield: ${n?'ACTIVATED':'DEACTIVATED'}`,n?'ok':'warn'); return n})
    } else if(cmd==='engage'){
      setWeaponsArmed(true); addEvent('Weapons systems: ARMED','warn')
    } else if(cmd==='disengage'){
      setWeaponsArmed(false); addEvent('Weapons systems: SAFE','ok')
    } else if(cmd==='reboot'){
      addEvent('Soft reboot initiated','warn')
      setTimeout(()=>addEvent('Reboot complete — all nominal','ok'),3000)
    } else if(cmd==='status'){
      addEvent('Status check requested by operator','info')
    }
  },[addEvent])
  const tStr = now.toLocaleTimeString('en-US',{hour12:false})
  const dStr = now.toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric',year:'numeric'}).toUpperCase()
  const cpu=Math.round(sys.cpu),mem=Math.round(sys.mem),net=Math.round(sys.net),pwr=Math.round(sys.pwr)
  return (
    <div className="app">
      <ParticleField/>
      <div className="scan-line"/>
      <div className="grid-overlay"/>
      <div className="corner tl"/><div className="corner tr"/>
      <div className="corner bl"/><div className="corner br"/>
      <header className="topbar">
        <div className="topbar-l">
          <div className="brand">J.A.R.V.I.S.</div>
          <div className="brand-sub">Just A Rather Very Intelligent System \xb7 v3.1.0</div>
        </div>
        <div className="topbar-c">
          <div className="clock">{tStr}</div>
          <div className="date-str">{dStr}</div>
        </div>
        <div className="topbar-r">
          <div className="badge badge-ok">● ONLINE</div>
          <div className={`badge ${scanning?'badge-scan':shieldActive?'badge-shield':'badge-dim'}`}>
            {scanning?'◈ SCANNING':shieldActive?'⬡ SHIELDED':'◇ NOMINAL'}
          </div>
        </div>
      </header>
      <main className="layout">
        <aside className="side-l">
          <div className="section-title">SYSTEM METRICS</div>
          <Metric label="CPU LOAD" value={cpu} unit="%" pct={cpu} color="#00d4ff" warning={cpu>70} critical={cpu>88}/>
          <Metric label="MEMORY" value={mem} unit="%" pct={mem} color="#00d4ff" warning={mem>80} critical={mem>90}/>
          <Metric label="NETWORK I/O" value={net} unit=" Mb/s" pct={net} color="#00ffaa"/>
          <Metric label="ARC REACTOR" value={pwr} unit="%" pct={pwr} color="#aa88ff"/>
          <Metric label="CORE TEMP" value={sys.temp.toFixed(1)} unit="\xb0C" pct={(sys.temp-35)/30*100} color="#00d4ff" warning={sys.temp>58} critical={sys.temp>63}/>
          <div className="divider"/>
          <div className="info-grid">
            {[['UPTIME','99.7%'],['THREAT','CLEAR'],['CIPHER','AES-256'],
              ['BUILD','v3.1.0'],['NODES','12/12'],['LATENCY','4ms'],
              ['SIGNAL','98.2%'],['CORES','128']].map(([k,v]) => (
              <div key={k} className="info-cell">
                <span className="info-key">{k}</span>
                <span className={`info-val ${v==='CLEAR'||v==='99.7%'?'ok':''}`}>{v}</span>
              </div>
            ))}
          </div>
          <div className="divider"/>
          <DefenseSystems shieldActive={shieldActive} weaponsArmed={weaponsArmed}/>
        </aside>
        <div className="center">
          <div className={`reactor-wrap ${scanning?'scanning':''}`}>
            <ArcReactor scanning={scanning}/>
            {scanning && <><div className="scan-ring"/><div className="scan-ring scan-ring-2"/></>}
          </div>
          <div className="reactor-label">ARC REACTOR CORE</div>
          <div className="reactor-sub">OUTPUT: 3.2 GW \xa0|\xa0 TEMP: 4,200K \xa0|\xa0 EFF: {pwr}%</div>
          <div className="center-bottom">
            <div className="radar-wrap">
              <div className="section-title" style={{textAlign:'center',marginBottom:'8px'}}>RADAR</div>
              <Radar/>
            </div>
            <ThreatLevel level="MINIMAL"/>
          </div>
        </div>
        <aside className="side-r">
          <EventLog events={events}/>
        </aside>
      </main>
      <footer className="bottom">
        <CommandConsole onCmd={handleCmd}/>
      </footer>
    </div>
  )
}"""

APP_CSS = """.app {
  position: relative; width: 100vw; height: 100vh;
  display: flex; flex-direction: column;
  overflow: hidden; background: #020810;
  font-family: 'Rajdhani', 'Share Tech Mono', monospace;
}
.particle-canvas { position: absolute; inset: 0; pointer-events: none; z-index: 0; }
.grid-overlay {
  position: absolute; inset: 0; pointer-events: none; z-index: 1;
  background-image: linear-gradient(rgba(0,212,255,0.022) 1px, transparent 1px), linear-gradient(90deg, rgba(0,212,255,0.022) 1px, transparent 1px);
  background-size: 48px 48px;
}
.scan-line {
  position: absolute; left: 0; right: 0; height: 2px;
  background: linear-gradient(90deg, transparent, rgba(0,212,255,0.8), rgba(0,255,220,0.4), transparent);
  box-shadow: 0 0 8px rgba(0,212,255,0.35);
  animation: scanDown 7s linear infinite; z-index: 2; pointer-events: none;
}
@keyframes scanDown { 0% { top: -2px; opacity: 0; } 5% { opacity: 1; } 92% { opacity: 0.5; } 100% { top: 100vh; opacity: 0; } }
.corner { position: absolute; width: 22px; height: 22px; border-color: rgba(0,212,255,0.5); border-style: solid; z-index: 20; }
.tl { top: 10px; left: 10px; border-width: 2px 0 0 2px; }
.tr { top: 10px; right: 10px; border-width: 2px 2px 0 0; }
.bl { bottom: 10px; left: 10px; border-width: 0 0 2px 2px; }
.br { bottom: 10px; right: 10px; border-width: 0 2px 2px 0; }
.topbar {
  display: flex; align-items: center; justify-content: space-between;
  padding: 10px 30px; border-bottom: 1px solid rgba(0,212,255,0.15);
  background: rgba(0,6,18,0.88); backdrop-filter: blur(12px);
  z-index: 10; flex-shrink: 0; position: relative;
}
.topbar::after {
  content: ''; position: absolute; left: 0; right: 0; bottom: 0; height: 1px;
  background: linear-gradient(90deg, transparent, rgba(0,212,255,0.45), rgba(0,255,200,0.2), transparent);
}
.topbar-l { display: flex; flex-direction: column; gap: 3px; }
.topbar-r { display: flex; align-items: center; gap: 8px; }
.topbar-c { text-align: center; }
.brand { font-family: 'Orbitron', monospace; font-size: 20px; font-weight: 900; color: #00d4ff; text-shadow: 0 0 22px rgba(0,212,255,0.85), 0 0 55px rgba(0,212,255,0.3); letter-spacing: 6px; }
.brand-sub { font-size: 9px; color: rgba(0,212,255,0.35); letter-spacing: 2px; }
.clock { font-family: 'Orbitron', monospace; font-size: 28px; font-weight: 700; color: #00d4ff; text-shadow: 0 0 22px rgba(0,212,255,0.65); letter-spacing: 4px; }
.date-str { font-size: 9px; color: rgba(0,212,255,0.42); letter-spacing: 3px; margin-top: 2px; }
.badge { font-size: 9px; padding: 4px 12px; border: 1px solid rgba(0,212,255,0.2); border-radius: 2px; letter-spacing: 2px; color: rgba(0,212,255,0.5); font-family: 'Share Tech Mono', monospace; }
.badge-ok { border-color: rgba(0,255,170,0.4); color: #00ffaa; }
.badge-dim { border-color: rgba(0,212,255,0.12); color: rgba(0,212,255,0.38); }
.badge-scan { border-color: rgba(255,220,0,0.5); color: #ffdd00; animation: badgePulse 0.7s ease-in-out infinite alternate; }
.badge-shield { border-color: rgba(0,255,170,0.5); color: #00ffaa; animation: badgePulse 2s ease-in-out infinite alternate; }
@keyframes badgePulse { from { opacity: 0.7; } to { opacity: 1; box-shadow: 0 0 10px currentColor; } }
.layout { display: grid; grid-template-columns: 240px 1fr 280px; flex: 1; overflow: hidden; z-index: 5; min-height: 0; }
.side-l, .side-r { padding: 14px; border-color: rgba(0,212,255,0.1); background: rgba(0,5,14,0.72); backdrop-filter: blur(8px); overflow-y: auto; overflow-x: hidden; }
.side-l { border-right: 1px solid; }
.side-r { border-left: 1px solid; display: flex; flex-direction: column; }
.section-title { font-size: 8px; letter-spacing: 3.5px; color: rgba(0,212,255,0.42); margin-bottom: 12px; border-bottom: 1px solid rgba(0,212,255,0.07); padding-bottom: 6px; text-transform: uppercase; font-family: 'Orbitron', monospace; }
.metric { margin-bottom: 12px; }
.metric-head { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 5px; }
.metric-label { font-size: 9px; letter-spacing: 2px; color: rgba(0,212,255,0.38); font-weight: 600; }
.metric-val { font-family: 'Orbitron', monospace; font-size: 13px; font-weight: 700; transition: color 0.5s; }
.metric-unit { font-size: 8px; margin-left: 2px; opacity: 0.65; }
.metric-bar { height: 2px; background: rgba(0,212,255,0.06); border-radius: 2px; overflow: hidden; }
.metric-fill { height: 100%; border-radius: 2px; transition: width 1s ease, background 0.5s; }
.divider { height: 1px; background: rgba(0,212,255,0.07); margin: 14px 0; }
.info-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 9px 6px; }
.info-cell { display: flex; flex-direction: column; gap: 2px; }
.info-key { font-size: 7px; letter-spacing: 2px; color: rgba(0,212,255,0.28); }
.info-val { font-size: 10px; color: rgba(0,212,255,0.8); font-family: 'Share Tech Mono', monospace; }
.info-val.ok { color: #00ffaa; }
.defense-sys { margin-top: 4px; }
.def-row { display: grid; grid-template-columns: 72px 10px 1fr; gap: 6px; align-items: center; font-size: 9px; letter-spacing: 1.5px; margin-bottom: 8px; }
.def-name { color: rgba(0,212,255,0.42); }
.def-dot { font-size: 7px; }
.def-status { font-family: 'Share Tech Mono', monospace; font-size: 9px; }
.center { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; padding: 16px; position: relative; overflow: hidden; }
.center::before { content: ''; position: absolute; inset: 0; background: radial-gradient(ellipse at center, rgba(0,212,255,0.04) 0%, transparent 68%); pointer-events: none; }
.reactor-wrap { position: relative; width: min(44vh, 290px); height: min(44vh, 290px); }
.reactor-wrap::before { content: ''; position: absolute; inset: -40px; border-radius: 50%; background: radial-gradient(circle, rgba(0,212,255,0.06) 0%, transparent 65%); pointer-events: none; transition: all 0.6s; }
.reactor-wrap.scanning::before { animation: reactorGlow 0.5s ease-in-out infinite alternate; }
@keyframes reactorGlow { from { background: radial-gradient(circle, rgba(0,212,255,0.06) 0%, transparent 65%); } to { background: radial-gradient(circle, rgba(0,212,255,0.24) 0%, transparent 65%); } }
.scan-ring { position: absolute; inset: -12px; border-radius: 50%; border: 1.5px solid rgba(0,212,255,0.5); animation: expandRing 1.4s ease-out infinite; }
.scan-ring-2 { animation: expandRing 1.4s ease-out 0.7s infinite; }
@keyframes expandRing { 0% { transform: scale(1); opacity: 0.9; } 100% { transform: scale(1.45); opacity: 0; } }
.arc-reactor { width: 100%; height: 100%; }
.arc-reactor svg { width: 100%; height: 100%; filter: drop-shadow(0 0 14px rgba(0,212,255,0.55)); }
.ring-r1 { animation: spinCW 18s linear infinite; transform-origin: 100px 100px; }
.ring-r2 { animation: spinCCW 11s linear infinite; transform-origin: 100px 100px; }
.ring-r3 { animation: spinCW 6s linear infinite; transform-origin: 100px 100px; }
.tri { animation: triSpin 10s ease-in-out infinite; transform-origin: 100px 100px; }
.core { animation: corePulse 2.8s ease-in-out infinite; }
.core-mid { animation: corePulse 2.8s ease-in-out infinite 0.5s; }
.core-hot { animation: hotBeat 1.8s ease-in-out infinite; }
.core-pulse { animation: coreFlash 0.9s ease-in-out infinite; }
@keyframes spinCW { to { transform: rotate(360deg); } }
@keyframes spinCCW { to { transform: rotate(-360deg); } }
@keyframes triSpin { 0%,100% { transform: rotate(0deg); opacity: 0.85; } 50% { transform: rotate(180deg); opacity: 1; } }
@keyframes corePulse { 0%,100% { opacity: 0.75; } 50% { opacity: 1; filter: drop-shadow(0 0 10px rgba(0,212,255,0.9)); } }
@keyframes hotBeat { 0%,100% { opacity: 0.85; } 50% { opacity: 1; filter: drop-shadow(0 0 6px #00ffff); } }
@keyframes coreFlash { 0%,100% { opacity: 0.88; } 50% { opacity: 1; filter: drop-shadow(0 0 4px #ffffff); } }
.reactor-label { font-family: 'Orbitron', monospace; font-size: 9px; letter-spacing: 4px; color: rgba(0,212,255,0.58); }
.reactor-sub { font-size: 9px; letter-spacing: 1.5px; color: rgba(0,212,255,0.3); }
.center-bottom { display: flex; gap: 22px; align-items: flex-start; margin-top: 6px; }
.radar-wrap { display: flex; flex-direction: column; align-items: center; flex-shrink: 0; }
.radar-canvas { display: block; border-radius: 50%; box-shadow: 0 0 18px rgba(0,212,255,0.2), 0 0 4px rgba(0,212,255,0.15); }
.threat-level { min-width: 120px; }
.threat-label { font-family: 'Orbitron', monospace; font-size: 12px; font-weight: 700; letter-spacing: 2px; margin-bottom: 8px; transition: color 0.5s; }
.threat-bars { display: flex; gap: 4px; }
.threat-bar-seg { height: 7px; flex: 1; border-radius: 1px; transition: background 0.5s, box-shadow 0.5s; }
.event-log { display: flex; flex-direction: column; flex: 1; overflow: hidden; }
.log-scroll { flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 4px; }
.log-row { display: grid; grid-template-columns: 58px 10px 1fr; gap: 5px; align-items: start; font-size: 9px; line-height: 1.5; animation: slideIn 0.3s ease; }
@keyframes slideIn { from { opacity: 0; transform: translateX(8px); } to { opacity: 1; } }
.log-ts { color: rgba(0,212,255,0.26); font-size: 8px; padding-top: 1px; font-family: 'Share Tech Mono'; }
.log-dot { font-size: 6px; padding-top: 2px; }
.log-txt { color: rgba(0,212,255,0.7); }
.log-ok .log-txt { color: rgba(0,255,170,0.85); }
.log-warn .log-txt { color: rgba(255,170,0,0.9); }
.log-crit .log-txt { color: rgba(255,60,60,0.95); }
.console-wrap { display: flex; flex-direction: column; height: 100%; cursor: text; }
.console-hist { flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; margin-bottom: 6px; }
.c-line { font-size: 11px; line-height: 1.55; font-family: 'Share Tech Mono', monospace; }
.c-sys { color: rgba(0,212,255,0.36); font-size: 10px; }
.c-in { color: #00d4ff; font-weight: bold; }
.c-res { color: rgba(0,255,170,0.88); padding-left: 12px; }
.c-form { display: flex; align-items: center; gap: 8px; border-top: 1px solid rgba(0,212,255,0.1); padding-top: 7px; }
.c-prompt { color: #00d4ff; font-size: 16px; flex-shrink: 0; font-family: 'Share Tech Mono'; }
.c-input { flex: 1; background: none; border: none; outline: none; color: #00d4ff; font-family: 'Share Tech Mono', monospace; font-size: 12px; caret-color: #00d4ff; }
.c-input::placeholder { color: rgba(0,212,255,0.2); }
.bottom { padding: 10px 22px; border-top: 1px solid rgba(0,212,255,0.1); background: rgba(0,4,12,0.9); backdrop-filter: blur(10px); height: 130px; display: flex; flex-direction: column; z-index: 10; flex-shrink: 0; position: relative; }
.bottom::before { content: ''; position: absolute; left: 0; right: 0; top: 0; height: 1px; background: linear-gradient(90deg, transparent, rgba(0,212,255,0.38), transparent); }
.bottom .section-title { margin-bottom: 5px; }"""

FILES = {
    "index.html": INDEX_HTML,
    "src/main.jsx": MAIN_JSX,
    "src/index.css": INDEX_CSS,
    "src/App.jsx": APP_JSX,
    "src/App.css": APP_CSS,
}

ok = True
for path, content in FILES.items():
    status, resp = req("PUT", f"/projects/17/files/{path}", token=token, body={"content": content})
    symbol = "✓" if 200 <= status < 300 else "✗"
    print(f"  {symbol} {path} ({status})")
    if not (200 <= status < 300):
        ok = False
        print(f"    → {resp}")

print()
print("✓ All files uploaded." if ok else "✗ Some files failed.")
sys.exit(0 if ok else 1)
