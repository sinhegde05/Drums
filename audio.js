// =============================================
// AUDIO ENGINE v2 — audio.js
// Full signal chain:
//   source → velocity gain → filter → delay → reverb → analyser → master → out
//
// Supports:
//   - Real audio samples (CDN) with oscillator fallback
//   - User sample overrides per drum
//   - IR Reverb (ConvolverNode)
//   - Delay with feedback (DelayNode)
//   - Low-pass filter (BiquadFilterNode)
//   - AnalyserNode for waveform / VU meter
//   - MediaRecorder export
// =============================================


// ─────────────────────────────────────────────
// 1. AUDIO CONTEXT
// Created lazily on first user interaction.
// ─────────────────────────────────────────────
let ctx = null;

function getCtx() {
  if (!ctx) {
    ctx = new (window.AudioContext || window.webkitAudioContext)();
  }
  if (ctx.state === 'suspended') ctx.resume();
  return ctx;
}


// ─────────────────────────────────────────────
// 2. CDN SAMPLE URLS
// Free, open-licensed drum samples hosted on GitHub via jsDelivr.
// If any fail to load, we fall back to oscillator synthesis.
// ─────────────────────────────────────────────
const SAMPLE_URLS = {
  kick:    'https://cdn.jsdelivr.net/gh/gleitz/midi-js-soundfonts@gh-pages/FluidR3_GM/percussion-mp3/acoustic_bass_drum.mp3',
  snare:   'https://cdn.jsdelivr.net/gh/gleitz/midi-js-soundfonts@gh-pages/FluidR3_GM/percussion-mp3/acoustic_snare.mp3',
  hihat:   'https://cdn.jsdelivr.net/gh/gleitz/midi-js-soundfonts@gh-pages/FluidR3_GM/percussion-mp3/closed_hi_hat.mp3',
  openhat: 'https://cdn.jsdelivr.net/gh/gleitz/midi-js-soundfonts@gh-pages/FluidR3_GM/percussion-mp3/open_hi_hat.mp3',
  clap:    'https://cdn.jsdelivr.net/gh/gleitz/midi-js-soundfonts@gh-pages/FluidR3_GM/percussion-mp3/hand_clap.mp3',
  tom:     'https://cdn.jsdelivr.net/gh/gleitz/midi-js-soundfonts@gh-pages/FluidR3_GM/percussion-mp3/high_floor_tom.mp3',
  crash:   'https://cdn.jsdelivr.net/gh/gleitz/midi-js-soundfonts@gh-pages/FluidR3_GM/percussion-mp3/crash_cymbal_1.mp3',
  rim:     'https://cdn.jsdelivr.net/gh/gleitz/midi-js-soundfonts@gh-pages/FluidR3_GM/percussion-mp3/side_stick.mp3',
};

// IR Reverb impulse response — concert hall recording
const IR_URL = 'https://cdn.jsdelivr.net/gh/cwilso/Audio-Input-Effects@master/sounds/irHall.ogg';

// Decoded AudioBuffers stored here after loading
const buffers = {}; // { kick: AudioBuffer, snare: AudioBuffer, ... }
let irBuffer = null; // The IR reverb buffer


// ─────────────────────────────────────────────
// 3. SAMPLE LOADER
// Fetches all samples + IR in parallel on init.
// Reports loading progress via callback.
// ─────────────────────────────────────────────

// Called externally: AudioEngine.init(onProgress)
// onProgress(loaded, total, drumName) lets the UI show a loading bar
async function loadSamples(onProgress) {
  const ac = getCtx();
  const drums = Object.keys(SAMPLE_URLS);
  const total = drums.length + 1; // +1 for IR
  let loaded = 0;

  // Helper: fetch a URL, decode as AudioBuffer, return it (or null on fail)
  async function fetchBuffer(url) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const arrayBuf = await res.arrayBuffer();
      return await ac.decodeAudioData(arrayBuf);
    } catch (e) {
      console.warn('Failed to load:', url, e.message);
      return null;
    }
  }

  // Load IR first (used by reverb node)
  irBuffer = await fetchBuffer(IR_URL);
  loaded++;
  if (onProgress) onProgress(loaded, total, 'reverb IR');

  // Load all drum samples in parallel
  const results = await Promise.all(
    drums.map(async (drum) => {
      const buf = await fetchBuffer(SAMPLE_URLS[drum]);
      loaded++;
      if (onProgress) onProgress(loaded, total, drum);
      return { drum, buf };
    })
  );

  results.forEach(({ drum, buf }) => {
    if (buf) buffers[drum] = buf;
    // If null, oscillator fallback will be used automatically
  });
}

// ─────────────────────────────────────────────
// 4. USER SAMPLE OVERRIDE
// Called when user uploads their own .mp3 for a drum.
// Replaces the CDN buffer with their custom one.
// ─────────────────────────────────────────────
async function loadUserSample(drum, file) {
  const ac = getCtx();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const buf = await ac.decodeAudioData(e.target.result);
        buffers[drum] = buf;         // override the CDN buffer
        resolve(true);
      } catch (err) {
        reject(err);
      }
    };
    reader.onerror = reject;
    reader.readAsArrayBuffer(file);
  });
}


// ─────────────────────────────────────────────
// 5. EFFECTS CHAIN
// Built once, reused for every hit.
// All sounds route through the same chain.
//
// Chain: hitGain → filter → delayMix → reverb → analyser → masterGain → out
// ─────────────────────────────────────────────

let effectsChain = null; // holds all nodes

function buildEffectsChain() {
  const ac = getCtx();

  // --- FILTER: BiquadFilterNode (low-pass) ---
  // Cutoff frequency: how high frequencies get through.
  // Low cutoff = muffled, high cutoff = bright/full.
  const filter = ac.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = 18000; // default: wide open (max ~20000Hz)
  filter.Q.value = 1;

  // --- DELAY ---
  // DelayNode holds the delayed signal.
  // feedbackGain feeds the output back into the delay = echo repeats.
  // dryGain passes the original signal through undelayed.
  // wetGain blends how much delayed signal you hear.
  const delay = ac.createDelay(2.0);       // max 2 seconds delay time
  delay.delayTime.value = 0.3;             // 300ms default

  const delayFeedback = ac.createGain();   // controls repeat count
  delayFeedback.gain.value = 0.2;          // 0 = no repeats, 0.9 = many

  const delayWet = ac.createGain();        // how much delay in the mix
  delayWet.gain.value = 0.0;              // default: off

  const delayDry = ac.createGain();        // the undelayed signal passthrough
  delayDry.gain.value = 1.0;

  // Delay routing: input → delay → delayWet → (merge)
  //                      ↑___delayFeedback__↑
  delay.connect(delayFeedback);
  delayFeedback.connect(delay);  // feedback loop
  delay.connect(delayWet);

  // --- REVERB: ConvolverNode ---
  // Convolver multiplies the sound with the IR buffer = room simulation.
  const convolver = ac.createConvolver();
  if (irBuffer) convolver.buffer = irBuffer;

  const reverbWet = ac.createGain();   // how much reverb in the mix
  reverbWet.gain.value = 0.0;         // default: off

  const reverbDry = ac.createGain();   // dry signal bypass around reverb
  reverbDry.gain.value = 1.0;

  // --- ANALYSER: for waveform + VU meter ---
  // Does not change the sound — just reads it.
  const analyser = ac.createAnalyser();
  analyser.fftSize = 2048;             // resolution of waveform data
  analyser.smoothingTimeConstant = 0.85;

  // --- MASTER GAIN ---
  const masterGain = ac.createGain();
  masterGain.gain.value = 0.8;

  // ── CONNECT THE CHAIN ──
  // filter → delayDry → (merge point A)
  // filter → delay   → delayWet → (merge point A)
  // (merge A) → reverbDry → (merge point B)
  // (merge A) → convolver → reverbWet → (merge point B)
  // (merge B) → analyser → masterGain → destination

  // We use a merger GainNode at each merge point
  const postDelay = ac.createGain();   // merge point A
  postDelay.gain.value = 1.0;

  const postReverb = ac.createGain();  // merge point B
  postReverb.gain.value = 1.0;

  // filter → both delay paths
  filter.connect(delayDry);
  filter.connect(delay);

  // both delay paths → postDelay merger
  delayDry.connect(postDelay);
  delayWet.connect(postDelay);

  // postDelay → both reverb paths
  postDelay.connect(reverbDry);
  postDelay.connect(convolver);

  // both reverb paths → postReverb merger
  reverbDry.connect(postReverb);
  reverbWet.connect(postReverb);

  // postReverb → analyser → master → out
  postReverb.connect(analyser);
  analyser.connect(masterGain);
  masterGain.connect(ac.destination);

  effectsChain = {
    input: filter,        // every hit connects HERE as its destination
    filter,
    delay,
    delayFeedback,
    delayWet,
    delayDry,
    convolver,
    reverbWet,
    reverbDry,
    analyser,
    masterGain,
  };

  return effectsChain;
}


// ─────────────────────────────────────────────
// 6. EFFECTS CONTROL API
// Called by the UI sliders/knobs.
// ─────────────────────────────────────────────

function setMasterVolume(val) {        // 0.0 – 1.0
  if (effectsChain) effectsChain.masterGain.gain.value = val;
}

function setFilterCutoff(hz) {         // 200 – 20000 Hz
  if (effectsChain) effectsChain.filter.frequency.value = hz;
}

function setDelayTime(seconds) {       // 0.0 – 1.0
  if (effectsChain) effectsChain.delay.delayTime.value = seconds;
}

function setDelayFeedback(val) {       // 0.0 – 0.9
  if (effectsChain) effectsChain.delayFeedback.gain.value = val;
}

function setDelayWet(val) {            // 0.0 – 1.0
  if (effectsChain) {
    effectsChain.delayWet.gain.value = val;
    effectsChain.delayDry.gain.value = 1.0 - val * 0.5; // keep some dry
  }
}

function setReverbWet(val) {           // 0.0 – 1.0
  if (effectsChain) {
    effectsChain.reverbWet.gain.value = val;
    effectsChain.reverbDry.gain.value = 1.0 - val * 0.6;
  }
}


// ─────────────────────────────────────────────
// 7. OSCILLATOR FALLBACK RECIPES
// Used when a sample fails to load.
// Same as v1 but now it routes through the effects chain.
// ─────────────────────────────────────────────
const oscRecipes = {
  kick:    { frequency: 150, type: 'sine',     decay: 0.4, freqDrop: true,  gain: 1.5 },
  snare:   { frequency: 200, type: 'triangle', decay: 0.2, noise: true,     gain: 1.0 },
  hihat:   { frequency: 800, type: 'square',   decay: 0.08,                 gain: 0.4 },
  openhat: { frequency: 600, type: 'square',   decay: 0.4,                  gain: 0.3 },
  clap:    { frequency: 1000,type: 'square',   decay: 0.15, noise: true,    gain: 0.8 },
  tom:     { frequency: 100, type: 'sine',     decay: 0.3, freqDrop: true,  gain: 1.2 },
  crash:   { frequency: 400, type: 'sawtooth', decay: 0.8,                  gain: 0.3 },
  rim:     { frequency: 1600,type: 'square',   decay: 0.05,                 gain: 0.6 },
};

function createNoiseBuffer(ac) {
  const size = ac.sampleRate * 0.1;
  const buf = ac.createBuffer(1, size, ac.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < size; i++) data[i] = Math.random() * 2 - 1;
  return buf;
}

function playOscillatorFallback(drum, velocity = 1.0) {
  const ac = getCtx();
  const chain = effectsChain || buildEffectsChain();
  const recipe = oscRecipes[drum];
  if (!recipe) return;

  const now = ac.currentTime;
  const osc = ac.createOscillator();
  const gainNode = ac.createGain();

  osc.type = recipe.type;
  osc.frequency.setValueAtTime(recipe.frequency, now);
  if (recipe.freqDrop) {
    osc.frequency.exponentialRampToValueAtTime(0.01, now + recipe.decay);
  }

  const vol = recipe.gain * velocity;
  gainNode.gain.setValueAtTime(vol, now);
  gainNode.gain.exponentialRampToValueAtTime(0.001, now + recipe.decay);

  osc.connect(gainNode);
  gainNode.connect(chain.input);  // ← routes through effects chain
  osc.start(now);
  osc.stop(now + recipe.decay);

  if (recipe.noise) {
    const noiseBuf = createNoiseBuffer(ac);
    const noiseSource = ac.createBufferSource();
    const noiseGain = ac.createGain();
    noiseSource.buffer = noiseBuf;
    noiseGain.gain.setValueAtTime(vol * 0.8, now);
    noiseGain.gain.exponentialRampToValueAtTime(0.001, now + recipe.decay);
    noiseSource.connect(noiseGain);
    noiseGain.connect(chain.input);
    noiseSource.start(now);
    noiseSource.stop(now + recipe.decay);
  }
}


// ─────────────────────────────────────────────
// 8. MAIN PLAY FUNCTION
// velocity: 0.0 – 1.0 (how hard the hit is)
// time: AudioContext time to schedule the hit (default: now)
// ─────────────────────────────────────────────
function playDrum(drum, velocity = 1.0, time = null) {
  const ac = getCtx();
  const chain = effectsChain || buildEffectsChain();
  const when = time !== null ? time : ac.currentTime;

  // Use real sample if loaded, otherwise oscillator
  if (buffers[drum]) {
    const source = ac.createBufferSource();
    source.buffer = buffers[drum];

    // Per-hit gain node for velocity
    const hitGain = ac.createGain();
    hitGain.gain.value = velocity;

    // source → hitGain → effects chain input
    source.connect(hitGain);
    hitGain.connect(chain.input);

    source.start(when);
  } else {
    // Fallback: oscillator synthesis
    playOscillatorFallback(drum, velocity);
  }
}


// ─────────────────────────────────────────────
// 9. MEDIARECORDER — Record & Export
// Taps into the Web Audio output stream.
// Call startRecording() / stopRecording() from app.js
// ─────────────────────────────────────────────
let mediaRecorder = null;
let recordedChunks = [];

function startRecording() {
  const ac = getCtx();
  const chain = effectsChain || buildEffectsChain();

  // Create a MediaStreamDestination — a special node
  // that exposes the audio as a MediaStream
  const streamDest = ac.createMediaStreamDestination();
  chain.masterGain.connect(streamDest);

  recordedChunks = [];
  mediaRecorder = new MediaRecorder(streamDest.stream, {
    mimeType: 'audio/webm;codecs=opus'
  });

  mediaRecorder.ondataavailable = (e) => {
    if (e.data.size > 0) recordedChunks.push(e.data);
  };

  mediaRecorder.start();
}

function stopRecording() {
  return new Promise((resolve) => {
    if (!mediaRecorder) return resolve(null);
    mediaRecorder.onstop = () => {
      const blob = new Blob(recordedChunks, { type: 'audio/webm' });
      resolve(blob);
    };
    mediaRecorder.stop();
  });
}

function downloadRecording(blob, filename = 'beatpad-recording.webm') {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}


// ─────────────────────────────────────────────
// 10. PUBLIC API
// Everything app.js needs, exposed on window.AudioEngine
// ─────────────────────────────────────────────
window.AudioEngine = {
  init: async (onProgress) => {
    getCtx();
    buildEffectsChain();
    await loadSamples(onProgress);
  },
  playDrum,
  loadUserSample,
  getAnalyser: () => effectsChain?.analyser || null,

  // Effects
  setMasterVolume,
  setFilterCutoff,
  setDelayTime,
  setDelayFeedback,
  setDelayWet,
  setReverbWet,

  // Recording
  startRecording,
  stopRecording,
  downloadRecording,
};
