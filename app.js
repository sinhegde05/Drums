// =============================================
// APP.JS v2 — UI Logic
//
// Handles:
//   - Loading screen + sample progress
//   - Pad interactions (mouse + touch + keyboard)
//   - 16-step sequencer with velocity per step
//   - Swing control
//   - Loop recording (tap while sequencer runs)
//   - Effects panel (reverb, delay, filter)
//   - Waveform visualizer + VU meter (canvas)
//   - Record & export
//   - Haptic feedback on mobile
// =============================================


// ─────────────────────────────────────────────
// 1. LOADING SCREEN
// AudioEngine.init() fetches samples async.
// We show a progress bar while it loads.
// ─────────────────────────────────────────────
const loadingScreen = document.getElementById('loading-screen');
const loadingBar    = document.getElementById('loading-bar');
const loadingLabel  = document.getElementById('loading-label');

async function initApp() {
  await AudioEngine.init((loaded, total, name) => {
    const pct = Math.round((loaded / total) * 100);
    loadingBar.style.width = pct + '%';
    loadingLabel.textContent = `Loading ${name}... ${pct}%`;
  });

  // Hide loading screen with a fade
  loadingScreen.style.opacity = '0';
  setTimeout(() => loadingScreen.style.display = 'none', 400);

  // Start the visualizer loop now that audio is ready
  startVisualizer();
}

// Start loading on first user interaction
// (required by browser audio policy)
let appStarted = false;
document.addEventListener('pointerdown', () => {
  if (!appStarted) {
    appStarted = true;
    initApp();
  }
}, { once: false });


// ─────────────────────────────────────────────
// 2. HAPTIC FEEDBACK
// navigator.vibrate() works on Android Chrome.
// Short 30ms buzz on each pad hit.
// ─────────────────────────────────────────────
function haptic(ms = 30) {
  if (navigator.vibrate) navigator.vibrate(ms);
}


// ─────────────────────────────────────────────
// 3. PAD INTERACTIONS
// We listen for mousedown + touchstart.
// touchstart has e.preventDefault() to stop
// the 300ms click delay on mobile.
// ─────────────────────────────────────────────
const pads = document.querySelectorAll('.pad');

pads.forEach(pad => {
  const drum = pad.dataset.drum;

  pad.addEventListener('mousedown', () => triggerPad(pad, drum));

  pad.addEventListener('touchstart', (e) => {
    e.preventDefault();
    triggerPad(pad, drum);
  });
});

function triggerPad(padEl, drum, velocity = 1.0) {
  AudioEngine.playDrum(drum, velocity);
  haptic();

  // Visual: add 'active' class, remove after 150ms
  padEl.classList.add('active');
  setTimeout(() => padEl.classList.remove('active'), 150);

  // If loop recording is on, record this hit
  if (isLoopRecording) recordLoopHit(drum, velocity);
}


// ─────────────────────────────────────────────
// 4. KEYBOARD INPUT
// ─────────────────────────────────────────────
const keyMap = {
  'q': 'kick', 'w': 'snare', 'e': 'hihat', 'r': 'openhat',
  'a': 'clap', 's': 'tom',   'd': 'crash', 'f': 'rim'
};

document.addEventListener('keydown', (e) => {
  if (e.repeat) return; // ignore held keys
  const key = e.key.toLowerCase();
  if (key === ' ') { e.preventDefault(); toggleSequencer(); return; }
  const drum = keyMap[key];
  if (!drum) return;
  const padEl = document.querySelector(`.pad[data-drum="${drum}"]`);
  if (padEl) triggerPad(padEl, drum);
});


// ─────────────────────────────────────────────
// 5. BPM CONTROL
// ─────────────────────────────────────────────
let bpm = 120;
const bpmSlider  = document.getElementById('bpm-slider');
const bpmDisplay = document.getElementById('bpm-display');

bpmSlider.addEventListener('input', () => {
  bpm = parseInt(bpmSlider.value);
  bpmDisplay.textContent = bpm;
  if (isPlaying) { stopSequencer(); startSequencer(); }
});

// Base step interval in ms (16th note = 1 beat / 4)
function baseStepMs() {
  return (60000 / bpm) / 4;
}


// ─────────────────────────────────────────────
// 6. VOLUME CONTROL
// ─────────────────────────────────────────────
const volSlider  = document.getElementById('vol-slider');
const volDisplay = document.getElementById('vol-display');

volSlider.addEventListener('input', () => {
  const val = parseInt(volSlider.value) / 100;
  AudioEngine.setMasterVolume(val);
  volDisplay.textContent = volSlider.value + '%';
});


// ─────────────────────────────────────────────
// 7. EFFECTS CONTROLS
// Each slider maps to an AudioEngine setter.
// ─────────────────────────────────────────────

// Reverb wet amount
document.getElementById('reverb-slider').addEventListener('input', (e) => {
  AudioEngine.setReverbWet(e.target.value / 100);
  document.getElementById('reverb-display').textContent = e.target.value + '%';
});

// Delay time
document.getElementById('delay-time-slider').addEventListener('input', (e) => {
  AudioEngine.setDelayTime(e.target.value / 1000); // ms → seconds
  document.getElementById('delay-time-display').textContent = e.target.value + 'ms';
});

// Delay feedback
document.getElementById('delay-fb-slider').addEventListener('input', (e) => {
  AudioEngine.setDelayFeedback(e.target.value / 100);
  document.getElementById('delay-fb-display').textContent = e.target.value + '%';
});

// Delay wet
document.getElementById('delay-wet-slider').addEventListener('input', (e) => {
  AudioEngine.setDelayWet(e.target.value / 100);
  document.getElementById('delay-wet-display').textContent = e.target.value + '%';
});

// Filter cutoff
document.getElementById('filter-slider').addEventListener('input', (e) => {
  const hz = parseInt(e.target.value);
  AudioEngine.setFilterCutoff(hz);
  document.getElementById('filter-display').textContent = hz >= 1000
    ? (hz / 1000).toFixed(1) + 'kHz'
    : hz + 'Hz';
});


// ─────────────────────────────────────────────
// 8. SWING CONTROL
// Swing delays every odd-numbered step slightly.
// Amount: 0 = straight, 100 = maximum swing.
// Stored as a ratio (0.0 – 0.5 extra delay).
// ─────────────────────────────────────────────
let swingAmount = 0; // 0.0 – 0.5

document.getElementById('swing-slider').addEventListener('input', (e) => {
  swingAmount = parseInt(e.target.value) / 200; // 0–100 → 0.0–0.5
  document.getElementById('swing-display').textContent = e.target.value + '%';
});

// Returns the ms to wait before this step fires
function stepDelay(stepIndex) {
  // Even steps: normal timing
  // Odd steps: normal + swing offset
  const base = baseStepMs();
  const swingOffset = (stepIndex % 2 === 1) ? base * swingAmount : 0;
  return base + swingOffset;
}


// ─────────────────────────────────────────────
// 9. STEP SEQUENCER — 16 STEPS
//
// State: seqState[drum][stepIndex] = { on: bool, velocity: 0.0–1.0 }
// ─────────────────────────────────────────────
const SEQ_DRUMS  = ['kick', 'snare', 'hihat', 'clap', 'openhat', 'tom'];
const NUM_STEPS  = 16;

// Initialize state
const seqState = {};
SEQ_DRUMS.forEach(drum => {
  seqState[drum] = Array.from({ length: NUM_STEPS }, () => ({
    on: false,
    velocity: 1.0
  }));
});

// Build step buttons dynamically in the DOM
SEQ_DRUMS.forEach(drum => {
  const container = document.getElementById(`seq-${drum}`);
  if (!container) return;

  for (let i = 0; i < NUM_STEPS; i++) {
    const step = document.createElement('div');
    step.className = 'seq-step';
    step.dataset.step = i;

    // Left click = toggle on/off
    step.addEventListener('mousedown', (e) => {
      if (e.button === 0) toggleStep(drum, i, step);
      if (e.button === 2) openVelocityPicker(drum, i, step, e);
    });

    step.addEventListener('touchstart', (e) => {
      e.preventDefault();
      toggleStep(drum, i, step);
    });

    // Right click = set velocity
    step.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openVelocityPicker(drum, i, step, e);
    });

    container.appendChild(step);
  }
});

function toggleStep(drum, index, el) {
  const state = seqState[drum][index];
  state.on = !state.on;
  el.classList.toggle('on', state.on);
  updateStepOpacity(el, state);
}

// Velocity is shown as opacity of the step button:
// full velocity = full color, low velocity = dimmer
function updateStepOpacity(el, state) {
  el.style.opacity = state.on ? (0.3 + state.velocity * 0.7).toFixed(2) : '';
}


// ─────────────────────────────────────────────
// 10. VELOCITY PICKER
// A small popup that appears on right-click/long-press
// on a step. Shows a mini slider to set velocity.
// ─────────────────────────────────────────────
const velocityPicker = document.getElementById('velocity-picker');
const velocitySlider = document.getElementById('velocity-picker-slider');
let currentVelocityTarget = null;

function openVelocityPicker(drum, index, el, event) {
  currentVelocityTarget = { drum, index, el };
  velocitySlider.value = Math.round(seqState[drum][index].velocity * 100);
  velocityPicker.style.display = 'block';

  // Position near the click
  const rect = el.getBoundingClientRect();
  velocityPicker.style.left = Math.min(rect.left, window.innerWidth - 160) + 'px';
  velocityPicker.style.top  = (rect.top - 70 + window.scrollY) + 'px';
}

velocitySlider.addEventListener('input', () => {
  if (!currentVelocityTarget) return;
  const { drum, index, el } = currentVelocityTarget;
  const val = parseInt(velocitySlider.value) / 100;
  seqState[drum][index].velocity = val;
  updateStepOpacity(el, seqState[drum][index]);
});

document.addEventListener('pointerdown', (e) => {
  if (!velocityPicker.contains(e.target) &&
      !e.target.classList.contains('seq-step')) {
    velocityPicker.style.display = 'none';
    currentVelocityTarget = null;
  }
});


// ─────────────────────────────────────────────
// 11. SEQUENCER ENGINE
// Uses setTimeout instead of setInterval for
// more precise timing (setInterval drifts).
// ─────────────────────────────────────────────
let isPlaying    = false;
let currentStep  = 0;
let nextStepTime = 0; // AudioContext time for next step
let schedulerTimer = null;

const btnPlay  = document.getElementById('btn-play');
const btnClear = document.getElementById('btn-clear');

btnPlay.addEventListener('click', toggleSequencer);
btnClear.addEventListener('click', clearSequencer);

function toggleSequencer() {
  if (isPlaying) stopSequencer();
  else startSequencer();
}

function startSequencer() {
  isPlaying = true;
  currentStep = 0;
  btnPlay.textContent = '■ STOP';
  btnPlay.classList.add('playing');

  // We schedule slightly ahead using AudioContext time
  // for tight timing, but update visuals with setTimeout
  tick();
}

function stopSequencer() {
  isPlaying = false;
  btnPlay.textContent = '▶ PLAY';
  btnPlay.classList.remove('playing');
  clearTimeout(schedulerTimer);

  // Clear all step highlights
  document.querySelectorAll('.seq-step.playing')
    .forEach(el => el.classList.remove('playing'));

  currentStep = 0;
}

function tick() {
  if (!isPlaying) return;

  // Highlight current step
  document.querySelectorAll('.seq-step.playing')
    .forEach(el => el.classList.remove('playing'));

  SEQ_DRUMS.forEach(drum => {
    const container = document.getElementById(`seq-${drum}`);
    if (!container) return;
    const stepEl = container.children[currentStep];
    if (stepEl) stepEl.classList.add('playing');

    // Fire drum if step is on
    const state = seqState[drum][currentStep];
    if (state.on) {
      AudioEngine.playDrum(drum, state.velocity);
    }
  });

  // Advance step
  const delay = stepDelay(currentStep);
  currentStep = (currentStep + 1) % NUM_STEPS;

  // Schedule next tick
  schedulerTimer = setTimeout(tick, delay);
}

function clearSequencer() {
  SEQ_DRUMS.forEach(drum => {
    seqState[drum].forEach(s => { s.on = false; s.velocity = 1.0; });
    const container = document.getElementById(`seq-${drum}`);
    if (!container) return;
    Array.from(container.children).forEach(el => {
      el.classList.remove('on');
      el.style.opacity = '';
    });
  });
}


// ─────────────────────────────────────────────
// 12. LOOP RECORDING
// While the sequencer runs and loop record is ON,
// every pad hit gets quantized to the nearest step
// and written into seqState automatically.
// ─────────────────────────────────────────────
let isLoopRecording = false;
const btnLoopRec = document.getElementById('btn-loop-rec');

btnLoopRec.addEventListener('click', () => {
  isLoopRecording = !isLoopRecording;
  btnLoopRec.classList.toggle('active', isLoopRecording);
  btnLoopRec.textContent = isLoopRecording ? '⏺ RECORDING' : '⏺ LOOP REC';

  if (isLoopRecording && !isPlaying) startSequencer();
});

function recordLoopHit(drum, velocity) {
  if (!SEQ_DRUMS.includes(drum)) return;

  // Quantize: snap to nearest step
  const step = currentStep === 0 ? NUM_STEPS - 1 : currentStep - 1;

  const state = seqState[drum][step];
  state.on = true;
  state.velocity = velocity;

  // Update the visual step button
  const container = document.getElementById(`seq-${drum}`);
  if (!container) return;
  const stepEl = container.children[step];
  if (stepEl) {
    stepEl.classList.add('on');
    updateStepOpacity(stepEl, state);
  }
}


// ─────────────────────────────────────────────
// 13. USER SAMPLE OVERRIDE
// Each pad has a hidden file input.
// When user picks a file, we call loadUserSample().
// ─────────────────────────────────────────────
document.querySelectorAll('.sample-upload').forEach(input => {
  input.addEventListener('change', async (e) => {
    const drum = input.dataset.drum;
    const file = e.target.files[0];
    if (!file) return;

    try {
      await AudioEngine.loadUserSample(drum, file);
      // Show indicator on the pad
      const pad = document.querySelector(`.pad[data-drum="${drum}"]`);
      if (pad) pad.classList.add('custom-sample');
      showToast(`Custom sample loaded for ${drum}`);
    } catch (err) {
      showToast('Failed to load sample — try a different file');
    }
  });
});

function showToast(msg) {
  const toast = document.getElementById('toast');
  toast.textContent = msg;
  toast.classList.add('show');
  setTimeout(() => toast.classList.remove('show'), 2500);
}


// ─────────────────────────────────────────────
// 14. WAVEFORM VISUALIZER + VU METER
// Uses AnalyserNode from AudioEngine.
// Draws onto a <canvas> every animation frame.
// ─────────────────────────────────────────────
const waveCanvas = document.getElementById('waveform');
const waveCtx    = waveCanvas.getContext('2d');
const vuCanvas   = document.getElementById('vu-meter');
const vuCtx      = vuCanvas.getContext('2d');

function startVisualizer() {
  const analyser = AudioEngine.getAnalyser();
  if (!analyser) return;

  const bufferLength = analyser.frequencyBinCount; // half of fftSize
  const timeData     = new Uint8Array(bufferLength);
  const freqData     = new Uint8Array(bufferLength);

  function draw() {
    requestAnimationFrame(draw);

    analyser.getByteTimeDomainData(timeData); // waveform
    analyser.getByteFrequencyData(freqData);  // spectrum

    // ── WAVEFORM ──
    const W = waveCanvas.width;
    const H = waveCanvas.height;
    waveCtx.clearRect(0, 0, W, H);

    waveCtx.lineWidth   = 2;
    waveCtx.strokeStyle = '#ff3c00';
    waveCtx.shadowBlur  = 8;
    waveCtx.shadowColor = '#ff3c00';
    waveCtx.beginPath();

    const sliceWidth = W / bufferLength;
    let x = 0;
    for (let i = 0; i < bufferLength; i++) {
      const v = timeData[i] / 128.0;  // normalize 0–255 to 0–2
      const y = (v / 2) * H;
      i === 0 ? waveCtx.moveTo(x, y) : waveCtx.lineTo(x, y);
      x += sliceWidth;
    }
    waveCtx.stroke();

    // ── VU METER ──
    // Average frequency data = rough loudness indicator
    const avg = freqData.reduce((a, b) => a + b, 0) / freqData.length;
    const vuH = vuCanvas.height;
    const vuW = vuCanvas.width;
    const fillH = (avg / 255) * vuH;

    vuCtx.clearRect(0, 0, vuW, vuH);

    // Color: green → yellow → red based on level
    const r = Math.min(255, Math.round(avg * 2));
    const g = Math.max(0, Math.round(200 - avg));
    vuCtx.fillStyle = `rgb(${r}, ${g}, 0)`;
    vuCtx.fillRect(0, vuH - fillH, vuW, fillH);

    // Grid lines on VU
    vuCtx.strokeStyle = 'rgba(0,0,0,0.3)';
    vuCtx.lineWidth = 1;
    for (let i = 1; i < 5; i++) {
      const y = vuH * (i / 5);
      vuCtx.beginPath();
      vuCtx.moveTo(0, y);
      vuCtx.lineTo(vuW, y);
      vuCtx.stroke();
    }
  }

  draw();
}


// ─────────────────────────────────────────────
// 15. RECORD & EXPORT
// ─────────────────────────────────────────────
const btnRecord = document.getElementById('btn-record');
let isRecording = false;

btnRecord.addEventListener('click', async () => {
  if (!isRecording) {
    isRecording = true;
    btnRecord.textContent = '⏹ STOP REC';
    btnRecord.classList.add('recording');
    AudioEngine.startRecording();
    showToast('Recording started...');
  } else {
    isRecording = false;
    btnRecord.textContent = '⏺ RECORD';
    btnRecord.classList.remove('recording');
    const blob = await AudioEngine.stopRecording();
    if (blob) {
      AudioEngine.downloadRecording(blob);
      showToast('Recording saved!');
    }
  }
});
