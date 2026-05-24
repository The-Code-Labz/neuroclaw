/**
 * Game Engine — Loop, Renderer, Camera, Input
 */
const Engine = (() => {
  const canvas = document.getElementById('gameCanvas');
  const ctx = canvas.getContext('2d');
  const BASE_W = 320;
  const BASE_H = 180;

  let scale = 1;
  let frameId = 0;
  let lastTime = 0;
  let accumulator = 0;
  const STEP = 1000 / 60;

  const input = { left: false, right: false, jump: false, attack: false, pause: false, up: false, down: false };
  const keysPressed = new Set();
  let prevPause = false;

  function resize() {
    const ar = BASE_W / BASE_H;
    const cw = window.innerWidth;
    const ch = window.innerHeight;
    let w = cw, h = w / ar;
    if (h > ch) { h = ch; w = h * ar; }
    canvas.style.width = Math.floor(w) + 'px';
    canvas.style.height = Math.floor(h) + 'px';
    scale = Math.max(1, Math.floor(w / BASE_W));
    canvas.width = BASE_W * scale;
    canvas.height = BASE_H * scale;
    ctx.imageSmoothingEnabled = false;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
  }

  // Input handlers
  window.addEventListener('keydown', e => {
    keysPressed.add(e.code);
    if (['ArrowLeft','KeyA'] .includes(e.code)) input.left = true;
    if (['ArrowRight','KeyD'].includes(e.code)) input.right = true;
    if (['ArrowUp','KeyW','Space'].includes(e.code)) input.jump = true;
    if (e.code === 'KeyZ') input.jump = true;
    if (e.code === 'KeyX') input.attack = true;
    if (e.code === 'KeyP' || e.code === 'Escape') {
      if (!prevPause) input.pause = true;
      prevPause = true;
    }
    if (['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Space'].includes(e.code)) e.preventDefault();
  });
  window.addEventListener('keyup', e => {
    keysPressed.delete(e.code);
    if (['ArrowLeft','KeyA'] .includes(e.code)) input.left = false;
    if (['ArrowRight','KeyD'].includes(e.code)) input.right = false;
    if (['ArrowUp','KeyW','Space'].includes(e.code)) input.jump = false;
    if (e.code === 'KeyZ') input.jump = false;
    if (e.code === 'KeyX') input.attack = false;
    if (e.code === 'KeyP' || e.code === 'Escape') { input.pause = false; prevPause = false; }
  });

  // Touch
  const touchMap = { 'btn-left':'left','btn-right':'right','btn-jump':'jump','btn-attack':'attack' };
  Object.keys(touchMap).forEach(id => {
    const btn = document.getElementById(id);
    if (!btn) return;
    btn.addEventListener('touchstart', e => { e.preventDefault(); input[touchMap[id]] = true; });
    btn.addEventListener('touchend', e => { e.preventDefault(); input[touchMap[id]] = false; });
    btn.addEventListener('mousedown', e => { input[touchMap[id]] = true; });
    btn.addEventListener('mouseup', e => { input[touchMap[id]] = false; });
  });

  window.addEventListener('resize', resize);
  resize();

  // Camera
  class Camera {
    constructor() { this.x = 0; this.y = 0; }
    follow(target, mapW, mapH) {
      const tx = target.cx - BASE_W / 2;
      const ty = target.cy - BASE_H / 2;
      this.x += (tx - this.x) * 0.12;
      this.y += (ty - this.y) * 0.12;
      this.x = Math.max(0, Math.min(this.x, mapW - BASE_W));
      this.y = Math.max(0, Math.min(this.y, mapH - BASE_H));
    }
  }

  // Drawing helpers
  function drawRect(x, y, w, h, color) {
    ctx.fillStyle = color;
    ctx.fillRect(Math.round(x), Math.round(y), w, h);
  }
  function drawOutlineRect(x, y, w, h, color) {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.strokeRect(Math.round(x) + 0.5, Math.round(y) + 0.5, w - 1, h - 1);
  }
  function drawPixelText(text, x, y, color = '#fff', size = 8) {
    ctx.fillStyle = color;
    ctx.font = `${size}px "Press Start 2P", monospace`;
    ctx.fillText(text, Math.round(x), Math.round(y));
  }

  // Sprite drawing (procedural 8-bit art)
  function drawPlayer(p) {
    const x = Math.round(p.x), y = Math.round(p.y);
    const f = p.facing;
    const blink = p.invuln > 0 && Math.floor(p.anim / 4) % 2 === 0;
    if (blink) return;

    // Body
    drawRect(x + 2, y + 6, 8, 6, '#00f0ff');
    // Head
    drawRect(x + 2, y + 1, 8, 5, '#ffccaa');
    // Eyes
    drawRect(x + (f > 0 ? 7 : 3), y + 2, 2, 2, '#000');
    // Helmet plume
    drawRect(x + 3, y - 1, 6, 2, '#ff0055');
    // Legs (animate)
    const legOff = p.grounded && Math.abs(p.vx) > 0.3 ? (Math.floor(p.anim / 6) % 2) * 2 : 0;
    drawRect(x + 2, y + 12, 3, 4, '#004488');
    drawRect(x + 7 - legOff, y + 12, 3, 4, '#004488');
    // Sword
    if (p.attacking) {
      const sx = f > 0 ? x + 10 : x - 8;
      drawRect(sx, y + 4, 8, 2, '#ccc');
      drawRect(sx + (f > 0 ? 6 : 0), y + 2, 2, 6, '#888');
    } else {
      drawRect(x + (f > 0 ? 10 : -2), y + 8, 2, 6, '#888');
    }
  }

  function drawSlime(e) {
    if (!e.alive) return;
    const x = Math.round(e.x), y = Math.round(e.y);
    const squish = Math.floor(e.anim / 8) % 2;
    const col = e.invuln > 0 && Math.floor(e.anim / 3) % 2 ? '#fff' : '#39ff14';
    drawRect(x, y + squish, 14, 12 - squish, col);
    drawRect(x + 3, y + 3 + squish, 3, 3, '#000');
    drawRect(x + 9, y + 3 + squish, 3, 3, '#000');
  }

  function drawBat(e) {
    if (!e.alive) return;
    const x = Math.round(e.x), y = Math.round(e.y);
    const wing = Math.floor(e.anim / 4) % 2;
    drawRect(x + 2, y + 3, 10, 5, '#6600cc');
    drawRect(x + 4, y + 1, 2, 2, '#ff0000');
    drawRect(x + 8, y + 1, 2, 2, '#ff0000');
    if (wing) { drawRect(x - 2, y + 2, 4, 3, '#440088'); drawRect(x + 12, y + 2, 4, 3, '#440088'); }
    else { drawRect(x - 1, y + 4, 4, 2, '#440088'); drawRect(x + 11, y + 4, 4, 2, '#440088'); }
  }

  function drawBoss(e) {
    if (!e.alive) return;
    const x = Math.round(e.x), y = Math.round(e.y);
    const blink = e.invuln > 0 && Math.floor(e.anim / 3) % 2;
    const body = blink ? '#fff' : '#880022';
    // Body
    drawRect(x + 4, y + 4, 24, 24, body);
    drawRect(x + 6, y + 2, 20, 2, '#ff0055');
    // Eyes
    drawRect(x + 8, y + 10, 6, 6, '#000');
    drawRect(x + 18, y + 10, 6, 6, '#000');
    drawRect(x + 10, y + 12, 2, 2, '#ff0000');
    drawRect(x + 20, y + 12, 2, 2, '#ff0000');
    // Horns
    drawRect(x, y, 4, 6, '#ccc');
    drawRect(x + 28, y, 4, 6, '#ccc');
    // Health bar above
    const hpPct = e.hp / e.maxHp;
    drawRect(x, y - 6, 32, 4, '#330011');
    drawRect(x, y - 6, Math.round(32 * hpPct), 4, '#ff0055');
  }

  function drawTile(t) {
    const x = Math.round(t.x), y = Math.round(t.y);
    if (t.type === 'wall') {
      drawRect(x, y, t.w, t.h, '#2a0a3b');
      drawRect(x + 1, y + 1, t.w - 2, t.h - 2, '#3d1261');
      drawRect(x + 2, y + 2, t.w - 4, 2, '#522080');
      drawRect(x + 4, y + 6, 2, 2, '#1a0830');
      drawRect(x + 10, y + 10, 3, 2, '#1a0830');
    } else if (t.type === 'spike') {
      for (let i = 0; i < 2; i++) {
        ctx.fillStyle = '#cc0000';
        ctx.beginPath();
        ctx.moveTo(x + i * 8, y + 8);
        ctx.lineTo(x + i * 8 + 4, y);
        ctx.lineTo(x + i * 8 + 8, y + 8);
        ctx.fill();
      }
    }
  }

  function drawCoin(e, time) {
    if (!e.alive) return;
    const x = Math.round(e.x), y = Math.round(e.y);
    const bob = Math.sin(time * 0.1 + e.x) * 2;
    const col = Math.floor(time / 6) % 2 ? '#ffd700' : '#ffaa00';
    drawRect(x + 2, y + bob, 4, 8, col);
    drawRect(x, y + 2 + bob, 8, 4, col);
    drawRect(x + 3, y + 3 + bob, 2, 2, '#fff');
  }

  function drawHeart(e, time) {
    if (!e.alive) return;
    const x = Math.round(e.x), y = Math.round(e.y);
    const bob = Math.sin(time * 0.08 + e.x) * 1.5;
    drawRect(x + 2, y + bob, 8, 8, '#ff0055');
    drawRect(x, y + 2 + bob, 4, 4, '#ff0055');
    drawRect(x + 8, y + 2 + bob, 4, 4, '#ff0055');
    drawRect(x + 4, y + 4 + bob, 4, 4, '#ff88aa');
  }

  function drawKey(e, time) {
    if (!e.alive) return;
    const x = Math.round(e.x), y = Math.round(e.y);
    const bob = Math.sin(time * 0.1) * 2;
    drawRect(x + 2, y + bob, 8, 4, '#ffd700');
    drawRect(x + 8, y + 2 + bob, 4, 2, '#ffd700');
    drawRect(x + 8, y + 5 + bob, 2, 3, '#ffd700');
    drawRect(x + 5, y - 2 + bob, 2, 2, '#ffd700');
  }

  function drawExit(e) {
    const x = Math.round(e.x), y = Math.round(e.y);
    const glow = Math.sin(Date.now() / 200) * 0.3 + 0.7;
    ctx.globalAlpha = glow;
    drawRect(x + 2, y, 12, 16, '#00f0ff');
    drawRect(x + 5, y + 3, 6, 10, '#fff');
    ctx.globalAlpha = 1;
    drawOutlineRect(x, y - 2, TILE, TILE + 4, '#00f0ff');
  }

  function drawBg(cam, mapW, mapH) {
    // Stars
    ctx.fillStyle = '#0d0221';
    ctx.fillRect(0, 0, BASE_W, BASE_H);
    const seed = 12345;
    for (let i = 0; i < 40; i++) {
      const sx = ((i * 137 + seed) % mapW) - cam.x * 0.3;
      const sy = ((i * 97 + seed) % mapH) - cam.y * 0.3;
      if (sx > -2 && sx < BASE_W + 2 && sy > -2 && sy < BASE_H + 2) {
        ctx.fillStyle = i % 3 === 0 ? '#00f0ff' : i % 3 === 1 ? '#ff0055' : '#fff';
        ctx.fillRect(Math.round(sx % BASE_W), Math.round(sy % BASE_H), i % 5 === 0 ? 2 : 1, 1);
      }
    }
    // Distant mountains
    ctx.fillStyle = '#15082a';
    for (let mx = 0; mx < BASE_W + 20; mx += 4) {
      const my = 120 + Math.sin((mx + cam.x * 0.1) * 0.05) * 15;
      ctx.fillRect(mx, Math.round(my), 4, BASE_H - Math.round(my));
    }
  }

  return {
    canvas, ctx, BASE_W, BASE_H, input,
    resize, Camera,
    drawRect, drawOutlineRect, drawPixelText,
    drawPlayer, drawSlime, drawBat, drawBoss,
    drawTile, drawCoin, drawHeart, drawKey, drawExit, drawBg,
    get scale() { return scale; }
  };
})();
