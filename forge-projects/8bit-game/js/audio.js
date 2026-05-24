/**
 * Chiptune Audio Engine — Web Audio API
 * Generates 8-bit style waveforms in real-time. No external assets.
 */
const AudioEngine = (() => {
  let ctx = null;
  let masterGain = null;
  let musicEnabled = true;
  let sfxEnabled = true;

  const NOTE_FREQ = {
    'C3':130.81,'C#3':138.59,'D3':146.83,'D#3':155.56,'E3':164.81,'F3':174.61,'F#3':185.00,'G3':196.00,'G#3':207.65,'A3':220.00,'A#3':233.08,'B3':246.94,
    'C4':261.63,'C#4':277.18,'D4':293.66,'D#4':311.13,'E4':329.63,'F4':349.23,'F#4':369.99,'G4':392.00,'G#4':415.30,'A4':440.00,'A#4':466.16,'B4':493.88,
    'C5':523.25,'C#5':554.37,'D5':587.33,'D#5':622.25,'E5':659.25,'F5':698.46,'F#5':739.99,'G5':783.99,'G#5':830.61,'A5':880.00,'A#5':932.33,'B5':987.77,
    'C6':1046.50
  };

  function init() {
    if (ctx) return;
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    masterGain = ctx.createGain();
    masterGain.gain.value = 0.4;
    masterGain.connect(ctx.destination);
  }

  function resume() {
    if (ctx && ctx.state === 'suspended') ctx.resume();
  }

  function playTone(freq, duration, type = 'square', vol = 0.15, slideTo = null) {
    if (!sfxEnabled || !ctx) return;
    if (!Number.isFinite(freq) || freq <= 0) return;
    if (!Number.isFinite(duration) || duration <= 0) return;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    if (slideTo && Number.isFinite(slideTo)) osc.frequency.linearRampToValueAtTime(slideTo, t + duration);
    gain.gain.setValueAtTime(vol, t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + duration);
    osc.connect(gain);
    gain.connect(masterGain);
    osc.start(t);
    osc.stop(t + duration + 0.02);
  }

  function playNoise(duration, vol = 0.1) {
    if (!sfxEnabled || !ctx) return;
    if (!Number.isFinite(duration) || duration <= 0) return;
    const t = ctx.currentTime;
    const bufferSize = Math.max(1, Math.floor(ctx.sampleRate * duration));
    const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < bufferSize; i++) data[i] = Math.random() * 2 - 1;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(vol, t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + duration);
    source.connect(gain);
    gain.connect(masterGain);
    source.start(t);
  }

  const SFX = {
    jump: () => playTone(220, 0.1, 'square', 0.12, 440),
    land: () => playTone(110, 0.08, 'triangle', 0.08),
    attack: () => { playTone(660, 0.05, 'sawtooth', 0.1); playTone(880, 0.08, 'square', 0.08); },
    hit: () => { playTone(150, 0.2, 'sawtooth', 0.15, 80); playNoise(0.15, 0.08); },
    enemyHit: () => playTone(300, 0.1, 'square', 0.1, 100),
    coin: () => { playTone(880, 0.06, 'square', 0.1); setTimeout(() => playTone(1175, 0.1, 'square', 0.1), 60); },
    powerup: () => { playTone(523, 0.1, 'square', 0.1); setTimeout(() => playTone(659, 0.1, 'square', 0.1), 80); setTimeout(() => playTone(784, 0.2, 'square', 0.1), 160); },
    die: () => { playTone(400, 0.3, 'sawtooth', 0.15, 80); playNoise(0.4, 0.1); },
    bossHit: () => playTone(200, 0.15, 'square', 0.18, 60),
    select: () => playTone(600, 0.04, 'square', 0.08),
    start: () => { playTone(440, 0.1, 'square', 0.12); setTimeout(() => playTone(554, 0.1, 'square', 0.12), 100); setTimeout(() => playTone(659, 0.3, 'square', 0.12), 200); },
    stageClear: () => { [523,659,784,1047].forEach((f,i)=>setTimeout(()=>playTone(f,0.2,'square',0.1),i*120)); },
    step: () => playTone(80, 0.03, 'triangle', 0.04)
  };

  // Simple music sequencer
  let musicInterval = null;
  let musicPattern = null;
  let beatIndex = 0;

  const PATTERNS = {
    title: {
      tempo: 180,
      voices: [
        { type:'square', vol:0.06, notes:['E4','E4','G4','E4','D4','C4','D4','E4','G4','A4','G4','E4','D4','C4','D4','E4'] },
        { type:'triangle', vol:0.08, notes:['C3','C3','G3','C3','A2','F2','A2','C3','G2','D3','G2','C3','A2','F2','A2','C3'] }
      ]
    },
    stage: {
      tempo: 220,
      voices: [
        { type:'square', vol:0.05, notes:['E4','G4','A4','G4','E4','D4','E4','G4','E4','G4','A4','C5','B4','A4','G4','E4'] },
        { type:'triangle', vol:0.07, notes:['A2','A2','E3','A2','G2','F2','G2','A2','A2','A2','E3','A2','G2','F2','G2','A2'] }
      ]
    },
    boss: {
      tempo: 260,
      voices: [
        { type:'sawtooth', vol:0.06, notes:['E3','E3','F3','E3','D3','D3','E3','D3','C3','C3','D3','C3','B2','B2','C3','B2'] },
        { type:'square', vol:0.04, notes:['E4','D4','C4','B3','A3','G3','F3','E3','E4','D4','C4','B3','A3','G3','F3','E3'] }
      ]
    }
  };

  function startMusic(name) {
    if (!musicEnabled || !ctx) return;
    stopMusic();
    musicPattern = PATTERNS[name];
    if (!musicPattern) return;
    beatIndex = 0;
    const stepMs = Math.max(50, Math.floor(60000 / musicPattern.tempo / 4));
    musicInterval = setInterval(() => {
      musicPattern.voices.forEach(v => {
        if (!v.notes || !v.notes.length) return;
        const note = v.notes[beatIndex % v.notes.length];
        if (note && NOTE_FREQ[note]) {
          playTone(NOTE_FREQ[note], (stepMs / 1000) * 0.8, v.type, v.vol);
        }
      });
      beatIndex++;
    }, stepMs);
  }

  function stopMusic() {
    if (musicInterval) { clearInterval(musicInterval); musicInterval = null; }
  }

  function toggleMusic() { musicEnabled = !musicEnabled; if (!musicEnabled) stopMusic(); }
  function toggleSfx() { sfxEnabled = !sfxEnabled; }

  return { init, resume, SFX, startMusic, stopMusic, toggleMusic, toggleSfx };
})();
