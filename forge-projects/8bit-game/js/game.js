/**
 * Game Controller — State Machine, UI, Progression, Save/Load
 */
const Game = (() => {
  const SCREENS = ['title-screen','hud','pause-screen','gameover-screen','clear-screen','boss-warning'];
  const state = {
    mode: 'title', // title, playing, paused, gameover, clear, boss_intro, victory
    stage: 0, substage: 1,
    level: null, player: null, camera: null,
    enemies: [], particles: [], texts: [],
    timer: 0, boss: null, bossActive: false,
    shake: 0, slowMo: 0,
    save: null
  };

  const ui = {};
  SCREENS.forEach(id => ui[id] = document.getElementById(id));

  function showScreen(name) {
    SCREENS.forEach(s => ui[s].classList.toggle('active', s === name));
    if (name === 'hud') ui.hud.classList.add('active');
  }

  function hideScreens() {
    SCREENS.forEach(s => ui[s].classList.remove('active'));
    ui.hud.classList.add('active');
  }

  // Menu handlers
  document.querySelectorAll('.menu-btn').forEach(btn => {
    btn.addEventListener('click', () => handleMenu(btn.dataset.action));
    btn.addEventListener('mouseenter', () => AudioEngine.SFX.select());
  });

  function handleMenu(action) {
    AudioEngine.SFX.select();
    switch (action) {
      case 'start': startGame(0); break;
      case 'continue': continueGame(); break;
      case 'settings': toggleMusic(); break;
      case 'credits': alert('NEON KNIGHT\nCode: Forge Engine\nMusic: Web Audio Chiptune\n(c) 2025'); break;
      case 'resume': resumeGame(); break;
      case 'restart': restartStage(); break;
      case 'quit': goTitle(); break;
      case 'retry': restartStage(); break;
      case 'title': goTitle(); break;
      case 'next': nextStage(); break;
    }
  }

  // Save / Load
  function loadSave() {
    try {
      const raw = localStorage.getItem('neonknight_save');
      if (raw) state.save = JSON.parse(raw);
    } catch(e) { state.save = null; }
    if (!state.save) state.save = { stage: 0, highScore: 0, unlocked: 1 };
    document.getElementById('high-score').textContent = state.save.highScore;
    const contBtn = document.querySelector('[data-action="continue"]');
    if (contBtn) contBtn.disabled = state.save.stage === 0 && state.save.unlocked <= 1;
  }

  function writeSave() {
    try { localStorage.setItem('neonknight_save', JSON.stringify(state.save)); } catch(e) {}
  }

  function continueGame() {
    if (!state.save || state.save.stage === 0) return;
    startGame(state.save.stage);
  }

  // Core game flow
  function startGame(stageIndex) {
    AudioEngine.init();
    AudioEngine.resume();
    state.stage = stageIndex;
    state.substage = stageIndex + 1;
    state.mode = 'playing';
    state.timer = 0;
    state.bossActive = false;
    loadLevelState();
    hideScreens();
    AudioEngine.startMusic(stageIndex === 2 ? 'boss' : 'stage');
  }

  function loadLevelState() {
    state.level = loadLevel(state.stage);
    if (!state.level) { victory(); return; }
    state.player = new Player(state.level.spawn.x, state.level.spawn.y);
    state.camera = new Engine.Camera();
    state.enemies = state.level.entities
      .filter(e => e.type === 'slime' || e.type === 'bat')
      .map(e => e.type === 'slime' ? new Slime(e.x, e.y, e.dir) : new Bat(e.x, e.y, e.dir));
    state.boss = null;
    state.particles = [];
    state.texts = [];
    updateHUD();
  }

  function restartStage() {
    state.mode = 'playing';
    state.timer = 0;
    state.bossActive = false;
    loadLevelState();
    hideScreens();
    AudioEngine.startMusic(state.stage === 2 ? 'boss' : 'stage');
  }

  function nextStage() {
    state.stage++;
    if (state.stage >= LEVELS.length) { victory(); return; }
    state.substage = state.stage + 1;
    state.mode = 'playing';
    state.timer = 0;
    state.bossActive = false;
    loadLevelState();
    hideScreens();
    AudioEngine.startMusic(state.stage === 2 ? 'boss' : 'stage');
    // Save progress
    state.save.stage = state.stage;
    state.save.unlocked = Math.max(state.save.unlocked, state.stage + 1);
    writeSave();
  }

  function pauseGame() {
    if (state.mode !== 'playing') return;
    state.mode = 'paused';
    showScreen('pause-screen');
    AudioEngine.stopMusic();
  }

  function resumeGame() {
    if (state.mode !== 'paused') return;
    state.mode = 'playing';
    hideScreens();
    AudioEngine.startMusic(state.stage === 2 ? 'boss' : 'stage');
  }

  function goTitle() {
    state.mode = 'title';
    showScreen('title-screen');
    AudioEngine.stopMusic();
    AudioEngine.startMusic('title');
    loadSave();
  }

  function gameOver(reason = 'GAME OVER') {
    state.mode = 'gameover';
    document.getElementById('go-title').textContent = reason;
    document.getElementById('go-title').className = reason.includes('VICTORY') ? 'victory' : 'gameover';
    document.getElementById('go-reason').textContent = reason.includes('VICTORY') ? 'YOU SAVED THE REALM' : '';
    document.getElementById('go-score').textContent = state.player ? state.player.score : 0;
    document.getElementById('go-stage').textContent = `${state.substage}-${state.stage + 1}`;
    document.getElementById('go-coins').textContent = state.player ? state.player.coins : 0;
    showScreen('gameover-screen');
    AudioEngine.stopMusic();
    // Update high score
    const s = state.player ? state.player.score : 0;
    if (s > state.save.highScore) { state.save.highScore = s; writeSave(); }
  }

  function victory() {
    gameOver('VICTORY!');
    AudioEngine.SFX.stageClear();
  }

  function stageClear() {
    state.mode = 'clear';
    const timeBonus = Math.max(0, 300 - Math.floor(state.timer / 60)) * 10;
    const total = (state.player ? state.player.score : 0) + timeBonus;
    document.getElementById('clear-time').textContent = timeBonus;
    document.getElementById('clear-coins').textContent = state.player ? state.player.coins : 0;
    document.getElementById('clear-total').textContent = total;
    showScreen('clear-screen');
    AudioEngine.stopMusic();
    AudioEngine.SFX.stageClear();
    if (state.player) state.player.score = total;
  }

  function triggerBoss() {
    if (state.bossActive) return;
    state.bossActive = true;
    state.mode = 'boss_intro';
    showScreen('boss-warning');
    AudioEngine.stopMusic();
    setTimeout(() => {
      state.mode = 'playing';
      hideScreens();
      AudioEngine.startMusic('boss');
      // Spawn boss
      const spawn = state.level.bossTrigger || { x: 200, y: 80 };
      state.boss = new Boss(spawn.x, spawn.y);
      state.enemies.push(state.boss);
    }, 2500);
  }

  function spawnParticles(x, y, color, count = 8) {
    for (let i = 0; i < count; i++) state.particles.push(new Particle(x, y, color));
  }

  function updateHUD() {
    if (!state.player) return;
    const p = state.player;
    document.getElementById('hp-fill').style.width = (p.hp / p.maxHp * 100) + '%';
    document.getElementById('lives').textContent = p.lives;
    document.getElementById('stage').textContent = state.substage;
    document.getElementById('substage').textContent = state.stage + 1;
    document.getElementById('timer').textContent = String(Math.floor(state.timer / 60)).padStart(3, '0');
    document.getElementById('score').textContent = p.score;
    document.getElementById('coins').textContent = p.coins;
  }

  // Main Loop
  let lastTime = 0;
  let accumulator = 0;
  const STEP = 1000 / 60;

  function update() {
    if (state.mode === 'title' || state.mode === 'paused' || state.mode === 'gameover' || state.mode === 'clear') return;
    if (state.mode === 'boss_intro') return;

    const p = state.player;
    const lvl = state.level;
    if (!p || !lvl) return;

    state.timer++;
    if (state.shake > 0) state.shake--;
    if (state.slowMo > 0) state.slowMo--;

    // Check boss trigger
    if (lvl.bossTrigger && !state.bossActive && p.overlaps(lvl.bossTrigger)) {
      triggerBoss();
      return;
    }

    // Update player
    p.update(Engine.input, lvl.getCollisionRects(), lvl.getHazards(), state.enemies);

    // Entity interactions
    lvl.entities.forEach(e => {
      if (!e.alive || !p.overlaps(e)) return;
      if (e.type === 'coin') {
        e.alive = false;
        p.coins++;
        p.score += 50;
        spawnParticles(e.x, e.y, '#ffd700', 5);
        state.texts.push(new FloatingText(e.x, e.y, '+50', '#ffd700'));
        AudioEngine.SFX.coin();
      } else if (e.type === 'heart') {
        e.alive = false;
        p.heal(1);
        spawnParticles(e.x, e.y, '#ff0055', 6);
        AudioEngine.SFX.powerup();
      } else if (e.type === 'key') {
        e.alive = false;
        p.hasKey = true;
        p.score += 200;
        spawnParticles(e.x, e.y, '#ffd700', 8);
        state.texts.push(new FloatingText(e.x, e.y, 'KEY!', '#ffd700'));
        AudioEngine.SFX.powerup();
      }
    });

    // Exit
    if (lvl.exit && p.overlaps(lvl.exit)) {
      if (state.stage === 2 && state.boss && state.boss.alive) return; // need boss kill
      stageClear();
      return;
    }

    // Enemies
    state.enemies.forEach(e => {
      if (e instanceof Slime) e.update(lvl.getCollisionRects());
      else if (e instanceof Bat) e.update(p);
      else if (e instanceof Boss) e.update(p, lvl.getCollisionRects());
    });

    // Clean dead enemies
    state.enemies = state.enemies.filter(e => {
      if (!e.alive) {
        spawnParticles(e.cx, e.cy, '#ff0055', 10);
        state.texts.push(new FloatingText(e.x, e.y, '+100', '#fff'));
        if (e instanceof Boss) {
          state.shake = 30;
          for (let i = 0; i < 30; i++) spawnParticles(e.cx, e.cy, ['#ff0055','#00f0ff','#39ff14','#ffd700'][i%4], 30);
        }
        return false;
      }
      return true;
    });

    // Particles
    state.particles.forEach(pt => pt.update());
    state.particles = state.particles.filter(pt => pt.life > 0);

    // Texts
    state.texts.forEach(t => t.update());
    state.texts = state.texts.filter(t => t.life > 0);

    // Camera
    state.camera.follow(p, lvl.width * TILE, lvl.height * TILE);

    // Player death
    if (!p.alive) {
      gameOver('GAME OVER');
      return;
    }

    // Pause
    if (Engine.input.pause) {
      Engine.input.pause = false;
      pauseGame();
      return;
    }

    updateHUD();
  }

  function draw() {
    const { ctx, BASE_W, BASE_H } = Engine;
    const cam = state.camera;

    ctx.save();
    // Screen shake
    if (state.shake > 0) {
      ctx.translate((Math.random()-0.5)*state.shake*0.5, (Math.random()-0.5)*state.shake*0.5);
    }

    if (state.mode === 'title') {
      Engine.drawBg({x:0,y:0}, 800, 600);
      // Animated knight on title
      const t = Date.now() / 1000;
      Engine.drawPlayer({ x: 140 + Math.sin(t)*20, y: 110, w:12, h:16, facing: 1, grounded:true, vx:1, anim:Math.floor(t*60), attacking:false, invuln:0 });
      ctx.restore();
      return;
    }

    if (!state.level || !state.player) { ctx.restore(); return; }

    const lvl = state.level;
    const p = state.player;

    Engine.drawBg(cam, lvl.width * TILE, lvl.height * TILE);

    ctx.translate(-Math.round(cam.x), -Math.round(cam.y));

    // Tiles
    lvl.tiles.forEach(t => {
      if (t.x + t.w > cam.x && t.x < cam.x + BASE_W && t.y + t.h > cam.y && t.y < cam.y + BASE_H) {
        Engine.drawTile(t);
      }
    });

    // Exit
    if (lvl.exit) Engine.drawExit(lvl.exit);

    // Collectibles
    lvl.entities.forEach(e => {
      if (!e.alive) return;
      if (e.x + 16 < cam.x || e.x > cam.x + BASE_W || e.y + 16 < cam.y || e.y > cam.y + BASE_H) return;
      if (e.type === 'coin') Engine.drawCoin(e, state.timer);
      else if (e.type === 'heart') Engine.drawHeart(e, state.timer);
      else if (e.type === 'key') Engine.drawKey(e, state.timer);
    });

    // Enemies
    state.enemies.forEach(e => {
      if (e.x + 40 < cam.x || e.x > cam.x + BASE_W || e.y + 40 < cam.y || e.y > cam.y + BASE_H) return;
      if (e instanceof Slime) Engine.drawSlime(e);
      else if (e instanceof Bat) Engine.drawBat(e);
      else if (e instanceof Boss) Engine.drawBoss(e);
    });

    // Player
    Engine.drawPlayer(p);

    // Particles
    state.particles.forEach(pt => pt.draw(ctx));

    // Floating texts
    state.texts.forEach(t => t.draw(ctx));

    // Boss trigger outline
    if (lvl.bossTrigger && !state.bossActive) {
      Engine.drawOutlineRect(lvl.bossTrigger.x, lvl.bossTrigger.y, lvl.bossTrigger.w, lvl.bossTrigger.h, '#ff0055');
    }

    ctx.restore();

    // Vignette flash on damage
    if (p.invuln > 50) {
      ctx.fillStyle = `rgba(255,0,0,${(p.invuln-50)/100})`;
      ctx.fillRect(0, 0, BASE_W, BASE_H);
    }
  }

  function loop(timestamp) {
    const dt = timestamp - lastTime;
    lastTime = timestamp;
    accumulator += dt;
    while (accumulator >= STEP) {
      update();
      accumulator -= STEP;
    }
    draw();
    requestAnimationFrame(loop);
  }

  // Init
  loadSave();
  goTitle();
  requestAnimationFrame(loop);

  return { state, startGame, pauseGame, resumeGame };
})();
