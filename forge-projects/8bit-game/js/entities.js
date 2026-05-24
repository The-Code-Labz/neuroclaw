/**
 * Entity System — Player, Enemies, Particles, Projectiles
 */
class Entity {
  constructor(x, y, w, h) {
    this.x = x; this.y = y; this.w = w; this.h = h;
    this.vx = 0; this.vy = 0;
    this.alive = true;
    this.grounded = false;
    this.facing = 1;
    this.invuln = 0;
    this.anim = 0;
  }
  get cx() { return this.x + this.w / 2; }
  get cy() { return this.y + this.h / 2; }
  rect() { return { x: this.x, y: this.y, w: this.w, h: this.h }; }
  overlaps(other) {
    return this.x < other.x + other.w && this.x + this.w > other.x &&
           this.y < other.y + other.h && this.y + this.h > other.y;
  }
}

class Player extends Entity {
  constructor(x, y) {
    super(x, y, 12, 16);
    this.hp = 3;
    this.maxHp = 3;
    this.lives = 3;
    this.speed = 1.6;
    this.jumpVel = -4.2;
    this.gravity = 0.25;
    this.friction = 0.85;
    this.attacking = false;
    this.attackTimer = 0;
    this.attackBox = null;
    this.stepTimer = 0;
    this.coins = 0;
    this.score = 0;
    this.hasKey = false;
  }

  update(input, walls, hazards, enemies) {
    if (this.invuln > 0) this.invuln--;
    this.anim++;

    // Horizontal
    if (input.left) { this.vx -= this.speed * 0.3; this.facing = -1; }
    if (input.right) { this.vx += this.speed * 0.3; this.facing = 1; }
    this.vx *= this.friction;
    this.x += this.vx;
    this.resolveX(walls);

    // Vertical
    if (input.jump && this.grounded) {
      this.vy = this.jumpVel;
      this.grounded = false;
      AudioEngine.SFX.jump();
    }
    this.vy += this.gravity;
    this.y += this.vy;
    this.grounded = false;
    this.resolveY(walls);

    // Attack
    if (input.attack && this.attackTimer <= 0) {
      this.attacking = true;
      this.attackTimer = 18;
      this.attackBox = {
        x: this.x + (this.facing > 0 ? this.w : -14),
        y: this.y + 2, w: 14, h: 12
      };
      AudioEngine.SFX.attack();
    }
    if (this.attackTimer > 0) {
      this.attackTimer--;
      if (this.attackTimer <= 0) { this.attacking = false; this.attackBox = null; }
    }

    // Hazards
    hazards.forEach(h => { if (this.overlaps(h)) this.takeDamage(1); });

    // Enemy collision
    enemies.forEach(e => {
      if (!e.alive) return;
      if (this.attacking && this.attackBox && e.overlaps(this.attackBox)) {
        e.takeDamage(1);
        this.score += 100;
        AudioEngine.SFX.enemyHit();
        this.attackTimer = 0;
        this.attacking = false;
      } else if (this.invuln <= 0 && e.overlaps(this.rect())) {
        this.takeDamage(1);
      }
    });

    // Step sound
    if (this.grounded && Math.abs(this.vx) > 0.5) {
      this.stepTimer++;
      if (this.stepTimer % 20 === 0) AudioEngine.SFX.step();
    }
  }

  resolveX(walls) {
    for (const w of walls) {
      if (this.overlaps(w)) {
        if (this.vx > 0) this.x = w.x - this.w;
        else if (this.vx < 0) this.x = w.x + w.w;
        this.vx = 0;
      }
    }
  }
  resolveY(walls) {
    for (const w of walls) {
      if (this.overlaps(w)) {
        if (this.vy > 0) { this.y = w.y - this.h; this.grounded = true; this.vy = 0; }
        else if (this.vy < 0) { this.y = w.y + w.h; this.vy = 0; }
      }
    }
  }

  takeDamage(amount) {
    if (this.invuln > 0) return;
    this.hp -= amount;
    this.invuln = 60;
    this.vy = -2.5;
    this.vx = -this.facing * 2;
    AudioEngine.SFX.hit();
    if (this.hp <= 0) this.die();
  }

  die() {
    this.lives--;
    AudioEngine.SFX.die();
    if (this.lives > 0) {
      this.hp = this.maxHp;
      this.invuln = 120;
    } else {
      this.alive = false;
    }
  }

  heal(amount) {
    this.hp = Math.min(this.hp + amount, this.maxHp);
    AudioEngine.SFX.powerup();
  }
}

class Slime extends Entity {
  constructor(x, y, dir = 1) {
    super(x, y, 14, 12);
    this.dir = dir;
    this.speed = 0.6;
    this.hp = 1;
    this.patrolStart = x;
    this.patrolDist = 48;
  }
  update(walls) {
    if (!this.alive) return;
    this.anim++;
    this.vx = this.dir * this.speed;
    this.x += this.vx;
    for (const w of walls) {
      if (this.overlaps(w)) {
        this.dir *= -1;
        this.x += this.dir * 2;
      }
    }
    if (Math.abs(this.x - this.patrolStart) > this.patrolDist) this.dir *= -1;
    this.vy += 0.25;
    this.y += this.vy;
    for (const w of walls) {
      if (this.overlaps(w)) {
        if (this.vy > 0) { this.y = w.y - this.h; this.vy = 0; }
        else if (this.vy < 0) { this.y = w.y + w.h; this.vy = 0; }
      }
    }
  }
  takeDamage(dmg) {
    this.hp -= dmg;
    if (this.hp <= 0) this.alive = false;
  }
}

class Bat extends Entity {
  constructor(x, y, dir = -1) {
    super(x, y, 14, 10);
    this.dir = dir;
    this.speed = 1.0;
    this.hp = 1;
    this.originY = y;
  }
  update(player) {
    if (!this.alive) return;
    this.anim++;
    this.x += this.dir * this.speed;
    this.y = this.originY + Math.sin(this.anim * 0.05) * 12;
    if (Math.abs(this.x - player.x) < 80 && Math.abs(this.y - player.y) < 60) {
      this.x += (player.x > this.x ? 0.6 : -0.6);
    }
    if (this.x < 0 || this.x > 800) this.dir *= -1;
  }
  takeDamage(dmg) {
    this.hp -= dmg;
    if (this.hp <= 0) this.alive = false;
  }
}

class Boss extends Entity {
  constructor(x, y) {
    super(x, y, 32, 32);
    this.maxHp = 12;
    this.hp = 12;
    this.phase = 1;
    this.dir = -1;
    this.speed = 0.9;
    this.attackCooldown = 0;
    this.jumpCooldown = 0;
    this.state = 'idle';
    this.stateTimer = 60;
  }
  update(player, walls) {
    if (!this.alive) return;
    this.anim++;
    if (this.invuln > 0) this.invuln--;

    this.stateTimer--;
    if (this.stateTimer <= 0) {
      const states = ['chase', 'jump', 'idle'];
      this.state = states[Math.floor(Math.random() * states.length)];
      this.stateTimer = 60 + Math.random() * 60;
    }

    if (this.state === 'chase') {
      this.dir = player.x > this.x ? 1 : -1;
      this.vx = this.dir * this.speed;
    } else if (this.state === 'jump' && this.grounded && this.jumpCooldown <= 0) {
      this.vy = -5;
      this.grounded = false;
      this.jumpCooldown = 90;
    } else {
      this.vx *= 0.9;
    }
    if (this.jumpCooldown > 0) this.jumpCooldown--;

    this.x += this.vx;
    this.resolveX(walls);
    this.vy += 0.25;
    this.y += this.vy;
    this.grounded = false;
    this.resolveY(walls);
  }
  takeDamage(dmg) {
    if (this.invuln > 0) return;
    this.hp -= dmg;
    this.invuln = 20;
    AudioEngine.SFX.bossHit();
    if (this.hp <= 8) this.speed = 1.3;
    if (this.hp <= 4) this.speed = 1.7;
    if (this.hp <= 0) this.alive = false;
  }
  resolveX(walls) { for (const w of walls) { if (this.overlaps(w)) { if (this.vx > 0) this.x = w.x - this.w; else if (this.vx < 0) this.x = w.x + w.w; this.vx = 0; this.dir *= -1; } } }
  resolveY(walls) { for (const w of walls) { if (this.overlaps(w)) { if (this.vy > 0) { this.y = w.y - this.h; this.grounded = true; this.vy = 0; } else if (this.vy < 0) { this.y = w.y + w.h; this.vy = 0; } } } }
}

class Particle {
  constructor(x, y, color, life = 30) {
    this.x = x; this.y = y;
    this.vx = (Math.random() - 0.5) * 3;
    this.vy = (Math.random() - 0.5) * 3;
    this.color = color;
    this.life = life;
    this.maxLife = life;
  }
  update() {
    this.x += this.vx;
    this.y += this.vy;
    this.vy += 0.1;
    this.life--;
  }
  draw(ctx) {
    ctx.globalAlpha = this.life / this.maxLife;
    ctx.fillStyle = this.color;
    ctx.fillRect(Math.round(this.x), Math.round(this.y), 2, 2);
    ctx.globalAlpha = 1;
  }
}

class FloatingText {
  constructor(x, y, text, color = '#fff') {
    this.x = x; this.y = y; this.text = text; this.color = color;
    this.life = 40; this.maxLife = 40; this.vy = -0.8;
  }
  update() { this.y += this.vy; this.life--; }
  draw(ctx) {
    ctx.globalAlpha = this.life / this.maxLife;
    ctx.fillStyle = this.color;
    ctx.font = '8px "Press Start 2P", monospace';
    ctx.fillText(this.text, Math.round(this.x), Math.round(this.y));
    ctx.globalAlpha = 1;
  }
}
