'use strict';

/* Guitar Tuner — pure HTML/CSS/JS offline PWA.
 * Pitch detection: McLeod Pitch Method (NSDF + key-maximum picking)
 * with parabolic interpolation for sub-cent precision.
 */
(function () {

  // ------------------------------------------------------------------ constants

  var STORE_A4 = 'gt.a4';
  var STORE_PRESET = 'gt.preset';

  var CAL_MIN = 430;
  var CAL_MAX = 450;
  var CAL_DEFAULT = 440;

  var MIN_FREQ = 55;          // A1 — covers Drop D, Open G, DADGAD, Eb
  var MAX_FREQ = 1300;
  var CLARITY_MIN = 0.42;     // NSDF peak threshold for voiced signal
  var NOISE_GATE_MIN = 0.0005; // RMS gate floor (iPhone raw mic level is tiny)
  var NOISE_FLOOR_MIN = 0.0002;
  var NOISE_FLOOR_MAX = 0.004; // keep adaptive gate from sticking after loud sounds
  var MPM_K = 0.88;           // key-maximum tolerance

  var ANALYZE_INTERVAL_MS = 40; // ~25 Hz analysis rate
  var HOLD_MS = 420;            // keep last reading after signal drops
  var FADE_MS = 460;            // then fade it out softly

  var IN_TUNE_CENTS = 3;
  var IN_TUNE_OUT_CENTS = 5.5;  // hysteresis
  var IN_TUNE_HOLD_MS = 320;    // must hold ±3¢ this long to mark a string tuned

  var METER_RANGE = 50;         // ±50 cents full scale
  var LED_N = 13;               // LED segments per side
  var STROBE_PX_PER_CENT = 8.5; // strobe drift speed
  var STROBE_DEADZONE = 0.6;    // cents — strobe locked when closer than this

  var HISTORY_LEN = 5;          // median window
  var EMA_ALPHA = 0.5;          // EMA after median
  var JUMP_RESET_CENTS = 100;   // note-change detection
  var JUMP_CONFIRM_FRAMES = 2;  // large jump must repeat this many frames

  var TONE_MS = 1800;

  var COLORS = {
    idle: [122, 134, 150],
    tuned: [16, 185, 129],
    flat: [245, 158, 11],
    sharp: [239, 68, 68]
  };

  var CHROMA = [
    ['C', ''], ['C', '♯'], ['D', ''], ['D', '♯'], ['E', ''], ['F', ''],
    ['F', '♯'], ['G', ''], ['G', '♯'], ['A', ''], ['A', '♯'], ['B', '']
  ];

  function S(midi, letter, acc) {
    return { midi: midi, letter: letter, acc: acc || '', oct: Math.floor(midi / 12) - 1 };
  }

  var PRESETS = [
    { id: 'standard', name: 'Standard', strings: [S(40, 'E', ''), S(45, 'A', ''), S(50, 'D', ''), S(55, 'G', ''), S(59, 'B', ''), S(64, 'E', '')] },
    { id: 'eb', name: 'E♭ Half Down', strings: [S(39, 'E', '♭'), S(44, 'A', '♭'), S(49, 'D', '♭'), S(54, 'G', '♭'), S(58, 'B', '♭'), S(63, 'E', '♭')] },
    { id: 'dropd', name: 'Drop D', strings: [S(38, 'D', ''), S(45, 'A', ''), S(50, 'D', ''), S(55, 'G', ''), S(59, 'B', ''), S(64, 'E', '')] },
    { id: 'openg', name: 'Open G', strings: [S(38, 'D', ''), S(43, 'G', ''), S(50, 'D', ''), S(55, 'G', ''), S(59, 'B', ''), S(62, 'D', '')] },
    { id: 'dadgad', name: 'DADGAD', strings: [S(38, 'D', ''), S(45, 'A', ''), S(50, 'D', ''), S(55, 'G', ''), S(57, 'A', ''), S(62, 'D', '')] },
    { id: 'chromatic', name: 'Chromatic', strings: null }
  ];

  // ------------------------------------------------------------------ DOM

  function $(id) { return document.getElementById(id); }

  var elPresets = $('presets');
  var elLedWrap = $('ledWrap');
  var elLedCanvas = $('ledCanvas');
  var elStrobeWrap = $('strobeWrap');
  var elStrobeCanvas = $('strobeCanvas');
  var elInputLevel = $('inputLevel');
  var elNoteDisplay = $('noteDisplay');
  var elNoteLetter = $('noteLetter');
  var elNoteAcc = $('noteAcc');
  var elNoteOct = $('noteOct');
  var elNoteSub = $('noteSub');
  var elReadout = $('readout');
  var elHzNow = $('hzNow');
  var elHzTarget = $('hzTarget');
  var elCentsVal = $('centsVal');
  var elStringsHead = $('stringsHead');
  var elModeLabel = $('modeLabel');
  var elModeHint = $('modeHint');
  var elStrings = $('strings');
  var elRefBtn = $('refBtn');
  var elRefNote = $('refNote');
  var elMicBtn = $('micBtn');
  var elMicLabel = $('micLabel');
  var elCalMinus = $('calMinus');
  var elCalPlus = $('calPlus');
  var elCalValue = $('calValue');
  var elToast = $('toast');

  var ledCanvasCtx = null;
  var strobeCanvasCtx = null;

  // ------------------------------------------------------------------ state

  var state = {
    presetIdx: 0,
    a4: CAL_DEFAULT,
    manualIdx: -1,     // -1 = auto matching
    running: false,
    refPlaying: false,
    lastAnalyzeAt: 0,
    wakeLock: null,
    lastResumeAt: 0,
    statusMsg: ''     // important message kept on screen (mic requesting / errors)
  };

  var audio = {
    ctx: null,
    stream: null,
    source: null,
    analyser: null,
    mute: null,
    sr: 48000,
    fftSize: 4096,
    timeBuf: null,
    byteBuf: null,
    useFloat: true,
    prefix: null,
    nsdf: null,
    peakVals: null,
    peakTaus: null
  };

  var pitch = {
    hist: [],
    smoothLog2: null,
    lastGoodAt: 0,
    noiseFloor: 0.0002,
    pendingJump: null,
    pendingJumpN: 0
  };

  var input = { raw: 0, level: 0, shown: -1 };

  var live = {
    valid: false,
    freq: 0,
    cents: 0,
    targetHz: 0,
    midi: 69,
    note: { letter: '–', acc: '', oct: '' },
    matchIdx: -1
  };

  var tunedMarks = [false, false, false, false, false, false];

  var track = { idx: -1, stable: false, since: 0, buzzAt: 0 };

  var view = {
    alpha: 0,
    state: 'idle',
    rgb: [122, 134, 150],
    smoothCents: 0,
    strobePhase: 0,
    lastTs: 0
  };

  var ledGeo = { w: 0, h: 0, dpr: 1, padX: 24, centerW: 24, gap: 3, segW: 7, top: 4, segH: 40 };
  var sgeo = { w: 0, h: 0, dpr: 1, period: 32 };

  var ref = { osc: null, osc2: null, gain: null, endTimer: 0 };

  var micBusy = false;
  var chipSig = '';
  var toastTimer = 0;

  // ------------------------------------------------------------------ small helpers

  function buzz(ms) {
    if (navigator.vibrate) {
      try { navigator.vibrate(ms); } catch (e) { /* ignore */ }
    }
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function freqOf(midi) {
    return state.a4 * Math.pow(2, (midi - 69) / 12);
  }

  function noteFromMidi(midi) {
    var pc = ((midi % 12) + 12) % 12;
    return { letter: CHROMA[pc][0], acc: CHROMA[pc][1], oct: Math.floor(midi / 12) - 1 };
  }

  function noteLabel(midi) {
    var n = noteFromMidi(midi);
    return n.letter + n.acc + n.oct;
  }

  function formatCents(c) {
    if (c > 999) c = 999;
    else if (c < -999) c = -999;
    var a = Math.abs(c).toFixed(1);
    var sign = c < -0.05 ? '−' : (c > 0.05 ? '+' : '');
    return sign + a + ' ¢';
  }

  function setText(el, val) {
    if (el._t !== val) {
      el._t = val;
      el.textContent = val;
    }
  }

  function setData(el, name, val) {
    if (!el._d) el._d = {};
    if (el._d[name] !== val) {
      el._d[name] = val;
      el.dataset[name] = val;
    }
  }

  function setClass(el, cls, key) {
    if (!el._c) el._c = {};
    if (el._c[key] !== cls) {
      el._c[key] = cls;
      el.className = cls;
    }
  }

  function setOpacity(el, val) {
    if (el._op !== val) {
      el._op = val;
      el.style.opacity = val;
    }
  }

  function showToast(msg) {
    elToast.textContent = msg;
    elToast.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () {
      elToast.classList.remove('show');
      toastTimer = 0;
    }, 6500);
  }

  // ------------------------------------------------------------------ settings

  function loadSettings() {
    try {
      var a4 = parseFloat(localStorage.getItem(STORE_A4));
      if (a4 >= CAL_MIN && a4 <= CAL_MAX) state.a4 = Math.round(a4);
      var pid = localStorage.getItem(STORE_PRESET);
      for (var i = 0; i < PRESETS.length; i++) {
        if (PRESETS[i].id === pid) state.presetIdx = i;
      }
    } catch (e) { /* storage unavailable */ }
  }

  function saveSetting(key, value) {
    try { localStorage.setItem(key, value); } catch (e) { /* ignore */ }
  }

  // ------------------------------------------------------------------ pitch mapping

  function mapPitch(f) {
    var preset = PRESETS[state.presetIdx];
    var out = { cents: 0, targetHz: 0, note: null, matchIdx: -1, midi: 69 };

    if (!preset.strings) {
      var mf = 69 + 12 * Math.log2(f / state.a4);
      var nearest = Math.round(mf);
      out.cents = (mf - nearest) * 100;
      out.midi = nearest;
      out.targetHz = state.a4 * Math.pow(2, (nearest - 69) / 12);
      out.note = noteFromMidi(nearest);
      out.matchIdx = ((nearest % 12) + 12) % 12;
      return out;
    }

    var strings = preset.strings;
    var idx = 0;
    var cents = 0;

    if (state.manualIdx >= 0 && state.manualIdx < strings.length) {
      idx = state.manualIdx;
      cents = 1200 * Math.log2(f / freqOf(strings[idx].midi));
    } else {
      var best = null;
      for (var i = 0; i < strings.length; i++) {
        var ci = 1200 * Math.log2(f / freqOf(strings[i].midi));
        if (best === null || Math.abs(ci) < Math.abs(best)) {
          best = ci;
          idx = i;
        }
      }
      cents = best;
    }

    var s = strings[idx];
    out.cents = cents;
    out.midi = s.midi;
    out.targetHz = freqOf(s.midi);
    out.note = { letter: s.letter, acc: s.acc, oct: s.oct };
    out.matchIdx = idx;
    return out;
  }

  function resetPitch() {
    pitch.hist.length = 0;
    pitch.smoothLog2 = null;
    pitch.lastGoodAt = 0;
    pitch.pendingJump = null;
    pitch.pendingJumpN = 0;
    live.valid = false;
    view.smoothCents = 0;
    view.alpha = 0;
    state.lastAnalyzeAt = 0;
    track.idx = -1;
    track.stable = false;
    track.since = 0;
    chipSig = '';
  }

  function resetSession() {
    for (var i = 0; i < tunedMarks.length; i++) tunedMarks[i] = false;
    track.idx = -1;
    track.stable = false;
    track.since = 0;
    chipSig = '';
  }

  // ------------------------------------------------------------------ audio context

  function getContext() {
    if (!audio.ctx) {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      try { audio.ctx = new AC(); } catch (e) { audio.ctx = null; }
    }
    return audio.ctx;
  }

  function resumeContext() {
    var ctx = getContext();
    if (ctx && ctx.state === 'suspended') {
      try {
        var p = ctx.resume();
        if (p && p.catch) p.catch(function () {});
      } catch (e) { /* ignore */ }
    }
    return ctx;
  }

  // ------------------------------------------------------------------ microphone

  var MIC_TIMEOUT_MS = 10000;
  var MIC_TIMEOUT_MSG = '마이크 응답이 없어요. Safari 설정 → 마이크 권한을 확인해 주세요.';

  function startMic() {
    // Immediate visible feedback on tap (iOS Safari gives no hover/active state)
    elMicLabel.textContent = '마이크 요청 중…';
    state.statusMsg = '마이크 권한을 허용해 주세요';
    setText(elNoteSub, state.statusMsg);

    if (micBusy) return;

    // Resume AudioContext inside the gesture, but never block getUserMedia if it fails
    try { resumeContext(); } catch (e) { /* ignore */ }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      var noApi = '마이크는 HTTPS 주소의 Safari에서만 사용할 수 있어요. https://hadongsu-a11y.github.io/guitar-tuner/ 를 열어 주세요.';
      state.statusMsg = noApi;
      setText(elNoteSub, noApi);
      updateMicUI();
      showToast(noApi);
      return;
    }

    micBusy = true;
    var req = { done: false, timedOut: false, timer: 0 };
    var finish = function () {
      req.done = true;
      micBusy = false;
      if (req.timer) { clearTimeout(req.timer); req.timer = 0; }
    };

    // Keep raw level on iOS (no echo cancel / noise suppress), but leave
    // autoGainControl at the platform default so quiet iPhone input is lifted.
    var constraints = {
      audio: { echoCancellation: false, noiseSuppression: false }
    };
    var onOk = function (stream) {
      if (req.timedOut) { stopTracks(stream); return; }
      finish();
      state.statusMsg = '';
      onMicStream(stream);
    };
    var onFail = function (err) {
      if (req.timedOut) return;
      finish();
      handleMicError(err);
    };

    req.timer = window.setTimeout(function () {
      if (req.done) return;
      req.timedOut = true;
      micBusy = false;
      req.timer = 0;
      state.statusMsg = MIC_TIMEOUT_MSG;
      updateMicUI();
      setText(elNoteSub, MIC_TIMEOUT_MSG);
      showToast(MIC_TIMEOUT_MSG);
    }, MIC_TIMEOUT_MS);

    var gum = null;
    try {
      gum = navigator.mediaDevices.getUserMedia(constraints);
    } catch (e) {
      finish();
      handleMicError(e);
      return;
    }
    if (!gum || !gum.then) {
      finish();
      handleMicError({ name: 'NotSupportedError', message: 'getUserMedia returned no promise' });
      return;
    }
    gum.then(onOk, function (err) {
      var name = err && err.name ? err.name : '';
      if (name === 'OverconstrainedError' || name === 'TypeError' ||
          name === 'NotSupportedError' || name === 'ConstraintNotSatisfiedError') {
        var simple = null;
        try {
          simple = navigator.mediaDevices.getUserMedia({ audio: true });
        } catch (e2) {
          onFail(e2);
          return;
        }
        if (simple && simple.then) simple.then(onOk, onFail);
        else onFail(err);
        return;
      }
      onFail(err);
    });
  }

  function onMicStream(stream) {
    if (state.running) stopMic(false);
    try {
      var ctx = resumeContext();
      if (!ctx) throw new Error('AudioContext unavailable');
      audio.stream = stream;
      audio.source = ctx.createMediaStreamSource(stream);
      audio.sr = ctx.sampleRate;
      audio.fftSize = audio.sr > 48000 ? 8192 : 4096;
      audio.analyser = ctx.createAnalyser();
      audio.analyser.fftSize = audio.fftSize;
      audio.analyser.smoothingTimeConstant = 0;
      audio.source.connect(audio.analyser);

      // keep Safari's audio graph pulling without making any sound
      // 1e-5 instead of 0 so WebKit never skips pulling the audio graph
      audio.mute = ctx.createGain();
      audio.mute.gain.value = 1e-5;
      audio.source.connect(audio.mute);
      audio.mute.connect(ctx.destination);

      audio.timeBuf = new Float32Array(audio.fftSize);
      audio.useFloat = typeof audio.analyser.getFloatTimeDomainData === 'function';
      audio.byteBuf = audio.useFloat ? null : new Uint8Array(audio.fftSize);
      audio.prefix = new Float64Array(audio.fftSize + 1);
      var maxTau = Math.min(Math.floor(audio.fftSize / 2), Math.ceil(audio.sr / MIN_FREQ) + 2);
      audio.nsdf = new Float32Array(maxTau + 3);
      audio.peakVals = new Float32Array(96);
      audio.peakTaus = new Int32Array(96);

      var tracks = stream.getAudioTracks ? stream.getAudioTracks() : [];
      if (tracks.length) {
        tracks[0].onended = function () {
          if (state.running) stopMic(true);
        };
      }
    } catch (e) {
      stopTracks(stream);
      audio.stream = null;
      showToast('마이크를 켜지 못했어요' + (e && e.message ? ' (' + e.message + ')' : '') + '. 다시 눌러 주세요.');
      updateMicUI();
      return;
    }
    resetPitch();
    resetSession();
    state.running = true;
    state.statusMsg = '';
    updateMicUI();
    requestWakeLock();
  }

  function stopTracks(stream) {
    if (!stream) return;
    try {
      var tracks = stream.getTracks ? stream.getTracks() : [];
      for (var i = 0; i < tracks.length; i++) tracks[i].stop();
    } catch (e) { /* ignore */ }
  }

  function stopMic(fromTrack) {
    state.running = false;
    if (audio.source) {
      try { audio.source.disconnect(); } catch (e) {}
      audio.source = null;
    }
    if (audio.analyser) {
      try { audio.analyser.disconnect(); } catch (e) {}
      audio.analyser = null;
    }
    if (audio.mute) {
      try { audio.mute.disconnect(); } catch (e) {}
      audio.mute = null;
    }
    if (audio.stream) {
      stopTracks(audio.stream);
      audio.stream = null;
    }
    resetPitch();
    resetSession();
    releaseWakeLock();
    updateMicUI();
    if (fromTrack) showToast('마이크 입력이 끊어졌어요. 다시 시작해 주세요.');
  }

  function handleMicError(err) {
    micBusy = false;
    var name = err && err.name ? err.name : '';
    var msg;
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
      msg = '마이크 권한이 거부되었어요. 아이폰 설정 > Safari > 마이크에서 허용하거나, Safari 주소창의 메뉴에서 마이크를 허용한 뒤 다시 눌러 주세요.';
    } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      msg = '마이크를 찾을 수 없어요. 기기에 마이크가 연결되어 있는지 확인해 주세요.';
    } else if (name === 'NotReadableError' || name === 'TrackStartError') {
      msg = '다른 앱이 마이크를 쓰고 있어요. 통화·녹음 앱을 닫고 다시 시도해 주세요.';
    } else if (name === 'AbortError') {
      msg = '마이크가 중단되었어요. 다시 눌러 주세요.';
    } else {
      msg = '마이크를 켜지 못했어요' + (err && err.message ? ' (' + err.message + ')' : '') + '. 다시 시도해 주세요.';
    }
    if (name) msg += ' [' + name + ']';
    state.running = false;
    state.statusMsg = msg;
    updateMicUI();
    setText(elNoteSub, msg);
    showToast(msg);
  }

  function reportUnexpectedError(text) {
    var msg = text ? ('오류: ' + text) : '오류가 발생했어요';
    state.statusMsg = msg;
    setText(elNoteSub, msg);
    showToast(msg);
  }

  function updateMicUI() {
    if (state.running) {
      elMicBtn.classList.add('on');
      elMicBtn.setAttribute('aria-pressed', 'true');
      elMicLabel.textContent = '듣는 중 · 탭하여 중지';
    } else {
      elMicBtn.classList.remove('on');
      elMicBtn.setAttribute('aria-pressed', 'false');
      elMicLabel.textContent = '튜닝 시작';
    }
  }

  function requestWakeLock() {
    if (!navigator.wakeLock || !navigator.wakeLock.request) return;
    try {
      navigator.wakeLock.request('screen').then(function (wl) {
        state.wakeLock = wl;
        wl.addEventListener('release', function () {
          if (state.wakeLock === wl) state.wakeLock = null;
        });
      }).catch(function () {});
    } catch (e) { /* ignore */ }
  }

  function releaseWakeLock() {
    if (state.wakeLock) {
      try { state.wakeLock.release(); } catch (e) { /* ignore */ }
      state.wakeLock = null;
    }
  }

  // ------------------------------------------------------------------ reference tone

  function refTarget() {
    var preset = PRESETS[state.presetIdx];
    if (!preset.strings) {
      if (live.valid && (performance.now() - pitch.lastGoodAt) < 1500) {
        return { midi: live.midi, label: noteLabel(live.midi) };
      }
      return { midi: 69, label: 'A4' };
    }
    var idx = state.manualIdx;
    if (idx < 0 || idx >= preset.strings.length) {
      if (live.valid && live.matchIdx >= 0 && live.matchIdx < preset.strings.length) idx = live.matchIdx;
      else idx = 0;
    }
    var s = preset.strings[idx];
    return { midi: s.midi, label: s.letter + s.acc + s.oct };
  }

  function updateRefLabel() {
    if (state.refPlaying) return;
    setText(elRefNote, refTarget().label);
  }

  function startTone(midi) {
    var ctx = audio.ctx;
    var f = freqOf(midi);
    var t0 = ctx.currentTime + 0.02;
    var dur = TONE_MS / 1000;

    // warm plucked-string spectrum
    var n = 24;
    var real = new Float32Array(n);
    var imag = new Float32Array(n);
    for (var k = 1; k < n; k++) {
      var a = 1 / Math.pow(k, 1.25);
      if (k % 2 === 0) a *= 0.72;
      imag[k] = a;
    }
    var wave = ctx.createPeriodicWave(real, imag, { disableNormalization: false });

    var osc = ctx.createOscillator();
    osc.setPeriodicWave(wave);
    osc.frequency.setValueAtTime(f, t0);

    var osc2 = ctx.createOscillator();
    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(f, t0);
    osc2.detune.setValueAtTime(3.5, t0); // gentle warmth

    var g2 = ctx.createGain();
    g2.gain.value = 0.2;

    var lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(Math.min(9000, f * 10), t0);
    lp.Q.value = 0.6;

    var g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(0.24, t0 + 0.012);
    g.gain.exponentialRampToValueAtTime(0.11, t0 + 0.38);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);

    osc.connect(lp);
    osc2.connect(g2);
    g2.connect(lp);
    lp.connect(g);
    g.connect(ctx.destination);

    osc.start(t0);
    osc2.start(t0);
    osc.stop(t0 + dur + 0.05);
    osc2.stop(t0 + dur + 0.05);

    ref.osc = osc;
    ref.osc2 = osc2;
    ref.gain = g;

    osc.onended = function () {
      if (ref.osc === osc) {
        ref.osc = null;
        ref.osc2 = null;
        ref.gain = null;
      }
    };
  }

  function toggleReference() {
    if (state.refPlaying) {
      stopReference();
      return;
    }
    var ctx = resumeContext();
    if (!ctx) {
      showToast('오디오를 시작할 수 없어요.');
      return;
    }
    var t = refTarget();
    try {
      startTone(t.midi);
    } catch (e) {
      showToast('기준음을 재생하지 못했어요.');
      return;
    }
    state.refPlaying = true;
    elRefBtn.classList.add('playing');
    elRefBtn.setAttribute('aria-pressed', 'true');
    setText(elRefNote, t.label);
    if (ref.endTimer) clearTimeout(ref.endTimer);
    ref.endTimer = window.setTimeout(function () {
      stopReference();
    }, TONE_MS + 80);
  }

  function stopReference() {
    if (ref.endTimer) {
      clearTimeout(ref.endTimer);
      ref.endTimer = 0;
    }
    if (ref.osc && audio.ctx) {
      var now = audio.ctx.currentTime;
      try {
        if (ref.gain) {
          ref.gain.gain.cancelScheduledValues(now);
          ref.gain.gain.setTargetAtTime(0.0001, now, 0.035);
        }
        ref.osc.stop(now + 0.16);
        if (ref.osc2) ref.osc2.stop(now + 0.16);
      } catch (e) { /* ignore */ }
    }
    ref.osc = null;
    ref.osc2 = null;
    ref.gain = null;
    if (state.refPlaying) {
      state.refPlaying = false;
      elRefBtn.classList.remove('playing');
      elRefBtn.setAttribute('aria-pressed', 'false');
    }
  }

  // ------------------------------------------------------------------ pitch detection (MPM / NSDF)

  function analyzeFrame(now) {
    var an = audio.analyser;
    if (!an || !audio.timeBuf) return;
    var buf = audio.timeBuf;
    var W = buf.length;
    var b, i;

    if (audio.useFloat) {
      an.getFloatTimeDomainData(buf);
    } else {
      an.getByteTimeDomainData(audio.byteBuf);
      for (b = 0; b < W; b++) buf[b] = (audio.byteBuf[b] - 128) / 128;
    }

    // remove DC, build prefix sums of squares
    var sum = 0;
    for (i = 0; i < W; i++) sum += buf[i];
    var mean = sum / W;
    var prefix = audio.prefix;
    prefix[0] = 0;
    var ss = 0;
    for (i = 0; i < W; i++) {
      var v = buf[i] - mean;
      buf[i] = v;
      ss += v * v;
      prefix[i + 1] = ss;
    }
    var rms = Math.sqrt(ss / W);

    // live mic input level for the slim level meter (0..1)
    input.raw = Math.min(1, rms * 18);

    // adaptive noise gate
    var gate = Math.max(NOISE_GATE_MIN, pitch.noiseFloor * 2.5);
    if (rms < gate) {
      pitch.noiseFloor += (rms - pitch.noiseFloor) * 0.05;
      pitch.noiseFloor = clamp(pitch.noiseFloor, NOISE_FLOOR_MIN, NOISE_FLOOR_MAX);
      return;
    }

    var sr = audio.sr;
    var nsdf = audio.nsdf;
    var tauMin = Math.max(2, Math.floor(sr / MAX_FREQ));
    var tauMax = Math.min(Math.floor(W / 2) - 1, Math.ceil(sr / MIN_FREQ));
    if (tauMax > nsdf.length - 2) tauMax = nsdf.length - 2;

    // NSDF(tau) = 2 * sum(x[j] x[j+tau]) / (sum x[j]^2 + sum x[j+tau]^2)
    var tau, j, limit, acc, m;
    for (tau = tauMin; tau <= tauMax; tau++) {
      limit = W - tau;
      acc = 0;
      for (j = 0; j + 3 < limit; j += 4) {
        acc += buf[j] * buf[j + tau] +
               buf[j + 1] * buf[j + tau + 1] +
               buf[j + 2] * buf[j + tau + 2] +
               buf[j + 3] * buf[j + tau + 3];
      }
      for (; j < limit; j++) acc += buf[j] * buf[j + tau];
      m = prefix[limit] + (prefix[W] - prefix[tau]);
      nsdf[tau] = m > 1e-12 ? (2 * acc) / m : 0;
    }

    // key maxima: the maximum of each positive lobe
    var peakVals = audio.peakVals;
    var peakTaus = audio.peakTaus;
    var peakCount = 0;
    var inLobe = false;
    var lobeMax = 0;
    var lobeTau = 0;
    var val;

    for (tau = tauMin; tau <= tauMax; tau++) {
      val = nsdf[tau];
      if (val > 0) {
        if (!inLobe) {
          inLobe = true;
          lobeMax = val;
          lobeTau = tau;
        } else if (val > lobeMax) {
          lobeMax = val;
          lobeTau = tau;
        }
      } else if (inLobe) {
        inLobe = false;
        if (lobeTau > tauMin && peakCount < peakVals.length) {
          peakVals[peakCount] = lobeMax;
          peakTaus[peakCount] = lobeTau;
          peakCount++;
        }
      }
    }
    if (inLobe && lobeTau > tauMin && peakCount < peakVals.length) {
      peakVals[peakCount] = lobeMax;
      peakTaus[peakCount] = lobeTau;
      peakCount++;
    }

    if (peakCount === 0) {
      pitch.noiseFloor += (rms - pitch.noiseFloor) * 0.01;
      return;
    }

    var highest = 0;
    for (i = 0; i < peakCount; i++) {
      if (peakVals[i] > highest) highest = peakVals[i];
    }
    if (highest < CLARITY_MIN) {
      pitch.noiseFloor += (rms - pitch.noiseFloor) * 0.01;
      pitch.noiseFloor = clamp(pitch.noiseFloor, NOISE_FLOOR_MIN, NOISE_FLOOR_MAX);
      return;
    }

    // first key maximum at least MPM_K * highest (avoids octave errors)
    var threshold = highest * MPM_K;
    var sel = -1;
    for (i = 0; i < peakCount; i++) {
      if (peakVals[i] >= threshold) {
        sel = i;
        break;
      }
    }
    if (sel < 0) sel = 0;

    var pTau = peakTaus[sel];
    var y1 = nsdf[pTau - 1];
    var y2 = nsdf[pTau];
    var y3 = nsdf[pTau + 1];
    var denom = y1 - 2 * y2 + y3;
    var shift = 0;
    if (denom !== 0) {
      shift = 0.5 * (y1 - y3) / denom;
      shift = clamp(shift, -1, 1);
    }
    var tauRef = pTau + shift;
    if (tauRef <= 0) return;
    var freq = sr / tauRef;
    if (freq < MIN_FREQ || freq > MAX_FREQ) return;

    onPitch(freq, rms, now);
  }

  function onPitch(freq, rms, now) {
    var h = pitch.hist;

    // sudden jump (> 100¢) = possible new note. Require the new pitch to show
    // up on consecutive frames before switching, so a brief harmonic or
    // octave glitch does not throw the reading.
    if (h.length > 0) {
      var jump = Math.abs(1200 * Math.log2(freq / h[h.length - 1]));
      if (jump > JUMP_RESET_CENTS) {
        if (pitch.pendingJump !== null &&
            Math.abs(1200 * Math.log2(freq / pitch.pendingJump)) < JUMP_RESET_CENTS) {
          pitch.pendingJumpN++;
        } else {
          pitch.pendingJump = freq;
          pitch.pendingJumpN = 1;
        }
        if (pitch.pendingJumpN < JUMP_CONFIRM_FRAMES) return;
        h.length = 0;
        pitch.smoothLog2 = null;
        pitch.pendingJump = null;
        pitch.pendingJumpN = 0;
      } else {
        pitch.pendingJump = null;
        pitch.pendingJumpN = 0;
      }
    }
    h.push(freq);
    if (h.length > HISTORY_LEN) h.shift();

    // median
    var s = h.slice().sort(function (a, b) { return a - b; });
    var n = s.length;
    var med = n % 2 === 1 ? s[n >> 1] : (s[(n >> 1) - 1] + s[n >> 1]) / 2;

    // EMA on log frequency
    var logMed = Math.log2(med);
    if (pitch.smoothLog2 === null) pitch.smoothLog2 = logMed;
    else pitch.smoothLog2 += (logMed - pitch.smoothLog2) * EMA_ALPHA;
    var f = Math.pow(2, pitch.smoothLog2);

    var mapped = mapPitch(f);
    live.valid = true;
    live.freq = f;
    live.cents = mapped.cents;
    live.targetHz = mapped.targetHz;
    live.midi = mapped.midi;
    live.note = mapped.note;
    live.matchIdx = mapped.matchIdx;
    pitch.lastGoodAt = now;
    pitch.noiseFloor += (Math.min(pitch.noiseFloor, rms * 0.25) - pitch.noiseFloor) * 0.02;
  }

  // ------------------------------------------------------------------ tuning marks

  function updateTune(now) {
    if (!state.running || !live.valid || (now - pitch.lastGoodAt) > 170 || view.alpha < 0.5) {
      if (track.stable || track.idx !== -1) {
        track.stable = false;
        track.since = 0;
        track.idx = -1;
      }
      return;
    }
    var preset = PRESETS[state.presetIdx];
    var idx = live.matchIdx;
    var c = live.cents;

    if (idx !== track.idx) {
      track.idx = idx;
      track.stable = false;
      track.since = 0;
    }

    var inZone = Math.abs(c) <= IN_TUNE_CENTS;
    var outZone = Math.abs(c) > IN_TUNE_OUT_CENTS;

    if (!track.stable) {
      if (inZone) {
        track.stable = true;
        track.since = now;
        if (now - track.buzzAt > 500) {
          track.buzzAt = now;
          buzz(12);
        }
      }
    } else if (outZone) {
      track.stable = false;
      track.since = 0;
      if (preset.strings && tunedMarks[idx]) tunedMarks[idx] = false;
    }

    if (track.stable && preset.strings && idx >= 0 && idx < tunedMarks.length && !tunedMarks[idx]) {
      if (now - track.since >= IN_TUNE_HOLD_MS) tunedMarks[idx] = true;
    }
  }

  function updateChips() {
    var preset = PRESETS[state.presetIdx];
    var liveOn = view.alpha > 0.35 && live.valid;
    var curIdx = liveOn ? live.matchIdx : -1;
    var stable = track.stable && liveOn ? 1 : 0;
    var sig = state.presetIdx + '|' + state.manualIdx + '|' + curIdx + '|' + stable + '|' +
      (tunedMarks[0] ? 1 : 0) + (tunedMarks[1] ? 1 : 0) + (tunedMarks[2] ? 1 : 0) +
      (tunedMarks[3] ? 1 : 0) + (tunedMarks[4] ? 1 : 0) + (tunedMarks[5] ? 1 : 0);
    if (sig === chipSig) return;
    chipSig = sig;

    var children = elStrings.children;
    var i, cls;

    if (!preset.strings) {
      for (i = 0; i < children.length; i++) {
        setClass(children[i], 'chroma-cell' + (i === curIdx ? ' match' : ''), 'ch' + i);
      }
      return;
    }

    for (i = 0; i < children.length; i++) {
      cls = 'string-btn';
      if (i === state.manualIdx) cls += ' locked';
      else if (i === curIdx) cls += ' match';
      if (i === curIdx && stable) cls += ' intune';
      if (tunedMarks[i]) cls += ' tuned';
      setClass(children[i], cls, 'sb' + i);
    }
  }

  // ------------------------------------------------------------------ UI builders

  function buildPresetChips() {
    elPresets.innerHTML = '';
    for (var i = 0; i < PRESETS.length; i++) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip' + (i === state.presetIdx ? ' active' : '');
      b.textContent = PRESETS[i].name;
      b.dataset.idx = String(i);
      b.setAttribute('aria-pressed', i === state.presetIdx ? 'true' : 'false');
      elPresets.appendChild(b);
    }
  }

  function buildStrings() {
    var preset = PRESETS[state.presetIdx];
    elStrings.innerHTML = '';
    elStrings.className = 'strings' + (preset.strings ? '' : ' chromatic');

    if (!preset.strings) {
      elStrings.setAttribute('aria-label', '반음 선택');
      for (var pc = 0; pc < 12; pc++) {
        var cell = document.createElement('div');
        cell.className = 'chroma-cell';
        cell.dataset.pc = String(pc);
        var nm = CHROMA[pc];
        cell.innerHTML = '<span class="s-note">' + nm[0] + (nm[1] ? '<span class="s-acc">' + nm[1] + '</span>' : '') + '</span>';
        elStrings.appendChild(cell);
      }
      return;
    }

    elStrings.setAttribute('aria-label', '기타 줄 선택');
    for (var i = 0; i < preset.strings.length; i++) {
      var s = preset.strings[i];
      var num = 6 - i;
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'string-btn';
      btn.dataset.idx = String(i);
      btn.setAttribute('aria-label', num + '번 줄 ' + s.letter + s.acc + s.oct);
      btn.setAttribute('aria-pressed', 'false');
      btn.innerHTML =
        '<span class="s-num">' + num + '</span>' +
        '<span class="s-note">' + s.letter + (s.acc ? '<span class="s-acc">' + s.acc + '</span>' : '') + '<span class="s-oct">' + s.oct + '</span></span>' +
        '<span class="s-check" aria-hidden="true">✓</span>';
      elStrings.appendChild(btn);
    }
  }

  function updateStaticUI() {
    elCalValue.innerHTML = state.a4 + '<span class="u"> Hz</span>';
    var preset = PRESETS[state.presetIdx];
    var manual = !!preset.strings && state.manualIdx >= 0;

    elStringsHead.dataset.mode = !preset.strings ? 'chroma' : (manual ? 'manual' : 'auto');
    if (!preset.strings) {
      elModeLabel.textContent = 'Chromatic';
      elModeHint.textContent = '가장 가까운 반음 표시';
    } else if (manual) {
      var s = preset.strings[state.manualIdx];
      elModeLabel.textContent = '고정 · ' + (6 - state.manualIdx) + '번 줄 ' + s.letter + s.acc + s.oct;
      elModeHint.textContent = '다시 탭하면 자동 복귀';
    } else {
      elModeLabel.textContent = '자동 매칭';
      elModeHint.textContent = '줄을 탭하면 고정';
    }

    for (var i = 0; i < elPresets.children.length; i++) {
      var b = elPresets.children[i];
      var on = i === state.presetIdx;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    chipSig = '';
    state.refPlaying ? null : setText(elRefNote, refTarget().label);
  }

  function updateTexts() {
    var alpha = view.alpha;
    var liveOn = alpha > 0.02 && live.valid;
    var preset = PRESETS[state.presetIdx];
    var mode;
    var stateName = view.state;
    var letter = '–';
    var acc = '';
    var oct = '';
    var sub = '';

    if (liveOn) {
      mode = 'live';
      letter = live.note.letter;
      acc = live.note.acc;
      oct = String(live.note.oct);
      if (stateName === 'tuned') sub = '정음';
      else if (stateName === 'flat') sub = '낮음 ♭';
      else if (stateName === 'sharp') sub = '높음 ♯';
      else sub = live.cents < 0 ? '낮음 ♭' : '높음 ♯';
    } else if (preset.strings && state.manualIdx >= 0) {
      var s = preset.strings[state.manualIdx];
      mode = 'target';
      stateName = 'target';
      letter = s.letter;
      acc = s.acc;
      oct = String(s.oct);
      sub = state.running ? '이 줄을 연주하세요' : '마이크를 켜고 연주하세요';
    } else {
      mode = 'idle';
      stateName = 'idle';
      sub = state.running ? '기타를 연주하세요' : '마이크를 켜고 연주하세요';
    }
    if (state.refPlaying) sub = '기준음 재생 중…';
    if (state.statusMsg) sub = state.statusMsg;

    setData(elNoteDisplay, 'mode', mode);
    setData(elNoteDisplay, 'state', stateName);
    setText(elNoteLetter, letter);
    setText(elNoteAcc, acc);
    setText(elNoteOct, oct);
    setText(elNoteSub, sub);

    var fade = liveOn ? (0.3 + 0.7 * alpha) : 1;
    var fadeStr = fade.toFixed(2);
    setOpacity(elNoteDisplay, fadeStr);
    setOpacity(elReadout, fadeStr);

    var hzNow, hzTgt, centsTxt, centsCls;
    if (liveOn) {
      hzNow = live.freq.toFixed(1);
      hzTgt = live.targetHz.toFixed(2);
      centsTxt = formatCents(live.cents);
      centsCls = stateName;
    } else {
      hzNow = '––';
      centsTxt = '–';
      centsCls = 'idle';
      if (preset.strings && state.manualIdx >= 0 && !state.refPlaying) {
        hzTgt = freqOf(preset.strings[state.manualIdx].midi).toFixed(2);
      } else {
        hzTgt = '––';
      }
    }
    setText(elHzNow, hzNow);
    setText(elHzTarget, hzTgt);
    setText(elCentsVal, centsTxt);
    setClass(elCentsVal, 'readout-val c-' + centsCls, 'cv');
  }

  // ------------------------------------------------------------------ canvas layout

  function layoutLED() {
    var rect = elLedWrap.getBoundingClientRect();
    var w = rect.width;
    var h = rect.height;
    if (w < 2 || h < 2) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 3);
    if (w === ledGeo.w && h === ledGeo.h && dpr === ledGeo.dpr) return;
    ledGeo.w = w;
    ledGeo.h = h;
    ledGeo.dpr = dpr;
    elLedCanvas.width = Math.round(w * dpr);
    elLedCanvas.height = Math.round(h * dpr);
    var padX = Math.max(22, Math.round(w * 0.075));
    var centerW = Math.max(22, Math.round(w * 0.07));
    var gap = 3;
    var area = w - padX * 2 - centerW;
    var segW = (area - 2 * (LED_N - 1) * gap) / (2 * LED_N);
    if (segW < 3) segW = 3;
    ledGeo.padX = padX;
    ledGeo.centerW = centerW;
    ledGeo.gap = gap;
    ledGeo.segW = segW;
    var vPad = Math.max(3, Math.round(h * 0.05));
    ledGeo.top = vPad;
    ledGeo.segH = h - vPad * 2;
  }

  function layoutStrobe() {
    var rect = elStrobeWrap.getBoundingClientRect();
    var w = rect.width;
    var h = rect.height;
    if (w < 2 || h < 2) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 3);
    if (w === sgeo.w && h === sgeo.h && dpr === sgeo.dpr) return;
    sgeo.w = w;
    sgeo.h = h;
    sgeo.dpr = dpr;
    elStrobeCanvas.width = Math.round(w * dpr);
    elStrobeCanvas.height = Math.round(h * dpr);
    sgeo.period = Math.max(26, Math.round(h * 0.8));
  }

  // ------------------------------------------------------------------ canvas drawing

  function roundRect(c, x, y, w, h, r) {
    c.beginPath();
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r);
    c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r);
    c.arcTo(x, y, x + w, y, r);
    c.closePath();
  }

  function drawLED() {
    var ctx = ledCanvasCtx;
    if (!ctx) return;
    var w = ledGeo.w;
    var h = ledGeo.h;
    if (w < 2 || h < 2) return;
    ctx.setTransform(ledGeo.dpr, 0, 0, ledGeo.dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    var N = LED_N;
    var segW = ledGeo.segW;
    var gap = ledGeo.gap;
    var top = ledGeo.top;
    var segH = ledGeo.segH;
    var padX = ledGeo.padX;
    var gridW = N * segW + (N - 1) * gap;
    var leftStart = padX;
    var rightStart = w - padX - gridW;
    var cx = w / 2;
    var rad = Math.min(3, segW * 0.34);

    var rgb = view.rgb;
    var r = rgb[0] | 0;
    var g = rgb[1] | 0;
    var b = rgb[2] | 0;
    var alpha = view.alpha;
    var isLive = alpha > 0.04 && live.valid;
    var cAbs = Math.min(METER_RANGE, Math.abs(view.smoothCents));
    var neg = view.smoothCents < 0;
    var step = METER_RANGE / N;
    var i, x;

    // unlit segments
    ctx.fillStyle = 'rgba(255,255,255,0.055)';
    for (i = 0; i < N; i++) {
      x = leftStart + i * (segW + gap);
      roundRect(ctx, x, top, segW, segH, rad);
      ctx.fill();
      x = rightStart + i * (segW + gap);
      roundRect(ctx, x, top, segW, segH, rad);
      ctx.fill();
    }

    // lit segments: from the centre outward on the active side
    if (isLive) {
      var last = Math.min(N, Math.ceil(cAbs / step));
      for (var k = 1; k <= N; k++) {
        var bri = clamp((cAbs - (k - 1) * step) / step, 0, 1);
        if (bri <= 0.01) continue;
        x = neg ? (leftStart + (N - k) * (segW + gap)) : (rightStart + (k - 1) * (segW + gap));
        var a = (0.22 + 0.68 * bri) * Math.min(1, alpha + 0.25);
        if (k === last || k === last - 1) a = Math.min(1, a + 0.14);
        ctx.fillStyle = 'rgba(' + r + ',' + g + ',' + b + ',' + a.toFixed(3) + ')';
        roundRect(ctx, x, top, segW, segH, rad);
        ctx.fill();

        if (k === last && bri > 0.12) {
          ctx.save();
          ctx.shadowColor = 'rgba(' + r + ',' + g + ',' + b + ',0.95)';
          ctx.shadowBlur = 16;
          ctx.fillStyle = 'rgba(' + r + ',' + g + ',' + b + ',' + (0.85 * alpha).toFixed(3) + ')';
          roundRect(ctx, x, top, segW, segH, rad);
          ctx.fill();
          ctx.restore();
          ctx.fillStyle = 'rgba(255,255,255,' + ((0.3 + 0.4 * bri) * alpha).toFixed(3) + ')';
          roundRect(ctx, x + segW * 0.27, top + segH * 0.14, segW * 0.46, segH * 0.72, Math.min(2, segW * 0.22));
          ctx.fill();
        }
      }
    }

    // ♭ / ♯ direction marks at the outer ends
    var glyph = Math.round(Math.min(26, segH * 0.52));
    ctx.font = '800 ' + glyph + 'px -apple-system, "SF Pro Display", "Helvetica Neue", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    var sideLit = isLive && cAbs >= 0.8;
    var leftOn = sideLit && neg;
    var rightOn = sideLit && !neg;

    ctx.fillStyle = leftOn ? 'rgba(' + r + ',' + g + ',' + b + ',0.95)' : 'rgba(255,255,255,0.26)';
    if (leftOn) {
      ctx.shadowColor = 'rgba(' + r + ',' + g + ',' + b + ',0.8)';
      ctx.shadowBlur = 10;
    }
    ctx.fillText('♭', padX * 0.5, h / 2 + 1);
    ctx.shadowBlur = 0;

    ctx.fillStyle = rightOn ? 'rgba(' + r + ',' + g + ',' + b + ',0.95)' : 'rgba(255,255,255,0.26)';
    if (rightOn) {
      ctx.shadowColor = 'rgba(' + r + ',' + g + ',' + b + ',0.8)';
      ctx.shadowBlur = 10;
    }
    ctx.fillText('♯', w - padX * 0.5, h / 2 + 1);
    ctx.shadowBlur = 0;

    // centre diamond: the 0¢ reference
    var tunedNow = view.state === 'tuned' && alpha > 0.35;
    var dRx = Math.min(ledGeo.centerW * 0.44, 11);
    var dRy = segH * 0.5;
    var dcy = top + segH / 2;

    ctx.beginPath();
    ctx.moveTo(cx, dcy - dRy);
    ctx.lineTo(cx + dRx, dcy);
    ctx.lineTo(cx, dcy + dRy);
    ctx.lineTo(cx - dRx, dcy);
    ctx.closePath();

    if (tunedNow) {
      ctx.save();
      ctx.shadowColor = 'rgba(' + r + ',' + g + ',' + b + ',0.95)';
      ctx.shadowBlur = 24;
      ctx.fillStyle = 'rgba(' + r + ',' + g + ',' + b + ',1)';
      ctx.fill();
      ctx.restore();
      var s2 = 0.44;
      ctx.beginPath();
      ctx.moveTo(cx, dcy - dRy * s2);
      ctx.lineTo(cx + dRx * s2, dcy);
      ctx.lineTo(cx, dcy + dRy * s2);
      ctx.lineTo(cx - dRx * s2, dcy);
      ctx.closePath();
      ctx.fillStyle = 'rgba(228,255,246,0.88)';
      ctx.fill();
    } else {
      ctx.fillStyle = 'rgba(255,255,255,0.055)';
      ctx.fill();
      if (live) {
        ctx.save();
        ctx.shadowColor = 'rgba(' + r + ',' + g + ',' + b + ',0.75)';
        ctx.shadowBlur = 12;
        ctx.lineWidth = 1.7;
        ctx.strokeStyle = 'rgba(' + r + ',' + g + ',' + b + ',0.85)';
        ctx.stroke();
        ctx.restore();
      } else {
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = 'rgba(255,255,255,0.32)';
        ctx.stroke();
      }
    }
  }

  function drawStrobe() {
    var ctx = strobeCanvasCtx;
    if (!ctx) return;
    var w = sgeo.w;
    var h = sgeo.h;
    if (w < 2 || h < 2) return;
    ctx.setTransform(sgeo.dpr, 0, 0, sgeo.dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    var P = sgeo.period;
    var ph = view.strobePhase % P;
    if (ph < 0) ph += P;
    var rgb = view.rgb;
    var r = rgb[0] | 0;
    var g = rgb[1] | 0;
    var b = rgb[2] | 0;
    var base = 0.09 + 0.91 * view.alpha;
    var half = P * 0.21;
    var edgeW = 24;
    var step = 2;

    for (var x = 0; x < w; x += step) {
      var rel = (x - ph) % P;
      if (rel < 0) rel += P;
      var d = rel < P / 2 ? rel : P - rel;
      if (d >= half) continue;
      var cs = Math.cos((d / half) * Math.PI / 2);
      var inten = cs * cs;
      var ef = 1;
      if (x < edgeW) ef = x / edgeW;
      else if (x > w - edgeW) ef = (w - x) / edgeW;
      var a = inten * ef * base;
      if (a < 0.008) continue;
      ctx.fillStyle = 'rgba(' + r + ',' + g + ',' + b + ',' + a.toFixed(3) + ')';
      ctx.fillRect(x, 0, step, h);
    }

    // in-tune glow across the ribbon centre
    if (view.state === 'tuned' && view.alpha > 0.4) {
      var grd = ctx.createLinearGradient(0, 0, w, 0);
      grd.addColorStop(0, 'rgba(16,185,129,0)');
      grd.addColorStop(0.5, 'rgba(16,185,129,' + (0.15 * view.alpha).toFixed(3) + ')');
      grd.addColorStop(1, 'rgba(16,185,129,0)');
      ctx.fillStyle = grd;
      ctx.fillRect(0, 0, w, h);
    }

    // top / bottom recess shade
    var vg = ctx.createLinearGradient(0, 0, 0, h);
    vg.addColorStop(0, 'rgba(7,9,12,0.9)');
    vg.addColorStop(0.3, 'rgba(7,9,12,0)');
    vg.addColorStop(0.7, 'rgba(7,9,12,0)');
    vg.addColorStop(1, 'rgba(7,9,12,0.9)');
    ctx.fillStyle = vg;
    ctx.fillRect(0, 0, w, h);

    // centre notches
    ctx.fillStyle = 'rgba(255,255,255,0.25)';
    ctx.beginPath();
    ctx.moveTo(w / 2 - 4, 0);
    ctx.lineTo(w / 2 + 4, 0);
    ctx.lineTo(w / 2, 5);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(w / 2 - 4, h);
    ctx.lineTo(w / 2 + 4, h);
    ctx.lineTo(w / 2, h - 5);
    ctx.closePath();
    ctx.fill();
  }

  // ------------------------------------------------------------------ main loop

  function frame(ts) {
    var now = ts;
    if (!view.lastTs) view.lastTs = now - 16;
    var dt = (now - view.lastTs) / 1000;
    view.lastTs = now;
    if (dt < 0) dt = 0;
    if (dt > 0.1) dt = 0.1;

    // iOS Safari can suspend the context behind our back — recover it
    if (state.running && audio.ctx && audio.ctx.state === 'suspended' &&
        (now - state.lastResumeAt) > 500) {
      state.lastResumeAt = now;
      resumeContext();
    }

    if (state.running && !state.refPlaying && audio.analyser &&
        (now - state.lastAnalyzeAt) >= ANALYZE_INTERVAL_MS) {
      state.lastAnalyzeAt = now;
      analyzeFrame(now);
    }

    // slim mic input level meter (0..1, smoothed)
    var lvlTarget = (state.running && !state.refPlaying && audio.analyser) ? input.raw : 0;
    input.level += (lvlTarget - input.level) * (1 - Math.exp(-dt / 0.07));
    if (input.level < 0.002) input.level = 0;
    var lvlShown = Math.round(input.level * 500) / 500;
    if (lvlShown !== input.shown) {
      input.shown = lvlShown;
      if (elInputLevel) elInputLevel.style.transform = 'scaleX(' + lvlShown.toFixed(3) + ')';
    }

    // reading visibility (hold, then fade)
    var alpha = 0;
    if (state.running && pitch.lastGoodAt > 0) {
      var age = now - pitch.lastGoodAt;
      if (age <= HOLD_MS) alpha = 1;
      else if (age < HOLD_MS + FADE_MS) alpha = 1 - (age - HOLD_MS) / FADE_MS;
      else alpha = 0;
    }
    view.alpha = alpha;

    // damped cents for the LED bar + strobe: snappy when the error is large,
    // heavy (0.14 s) inside ±6¢ so the needle/LED does not chatter
    var clamped = clamp(live.cents, -55, 55);
    var centsTarget = clamped * alpha;
    var nearTarget = Math.abs(centsTarget) <= 6;
    var k = 1 - Math.exp(-dt / (nearTarget ? 0.14 : 0.055));
    view.smoothCents += (centsTarget - view.smoothCents) * k;

    // state + colour
    var st = 'idle';
    if (alpha > 0.35 && live.valid) {
      if (Math.abs(live.cents) <= IN_TUNE_CENTS) st = 'tuned';
      else st = live.cents < 0 ? 'flat' : 'sharp';
    }
    view.state = st;
    var tgt = COLORS[st];
    var ck = Math.min(1, dt * 12);
    view.rgb[0] += (tgt[0] - view.rgb[0]) * ck;
    view.rgb[1] += (tgt[1] - view.rgb[1]) * ck;
    view.rgb[2] += (tgt[2] - view.rgb[2]) * ck;

    // strobe phase: flat drifts left, sharp drifts right, in tune stops
    if (alpha > 0.05 && Math.abs(view.smoothCents) > STROBE_DEADZONE) {
      view.strobePhase += view.smoothCents * STROBE_PX_PER_CENT * dt;
      var period = sgeo.period || 32;
      if (view.strobePhase > period * 1024 || view.strobePhase < -period * 1024) {
        view.strobePhase %= period;
      }
    }

    updateTune(now);
    updateChips();
    drawLED();
    drawStrobe();
    updateTexts();
    updateRefLabel();

    window.requestAnimationFrame(frame);
  }

  // ------------------------------------------------------------------ actions

  function setPreset(idx) {
    if (idx === state.presetIdx || idx < 0 || idx >= PRESETS.length) return;
    state.presetIdx = idx;
    state.manualIdx = -1;
    saveSetting(STORE_PRESET, PRESETS[idx].id);
    stopReference();
    buildStrings();
    resetSession();
    resetPitch();
    updateStaticUI();
  }

  function toggleManual(idx) {
    if (state.manualIdx === idx) state.manualIdx = -1;
    else state.manualIdx = idx;
    stopReference();
    resetPitch();
    updateStaticUI();
    buzz(8);
  }

  function setA4(v) {
    v = clamp(Math.round(v), CAL_MIN, CAL_MAX);
    if (v === state.a4) return;
    state.a4 = v;
    saveSetting(STORE_A4, String(v));
    stopReference();
    resetSession();
    resetPitch();
    updateStaticUI();
    buzz(6);
  }

  function onVisibility() {
    if (document.visibilityState === 'visible') {
      if (state.running) {
        resumeContext();
        requestWakeLock();
        resetPitch();
        layoutLED();
        layoutStrobe();
      }
    } else {
      stopReference();
      view.lastTs = 0;
    }
  }

  // ------------------------------------------------------------------ events

  function findUp(node, stop, cls) {
    var t = node;
    while (t && t !== stop) {
      if (t.classList && t.classList.contains(cls)) return t;
      t = t.parentNode;
    }
    return null;
  }

  elPresets.addEventListener('click', function (ev) {
    var chip = findUp(ev.target, elPresets, 'chip');
    if (!chip) return;
    var idx = parseInt(chip.dataset.idx, 10);
    if (isNaN(idx)) return;
    setPreset(idx);
    buzz(8);
  });

  elStrings.addEventListener('click', function (ev) {
    var btn = findUp(ev.target, elStrings, 'string-btn');
    if (!btn) return;
    var idx = parseInt(btn.dataset.idx, 10);
    if (isNaN(idx)) return;
    toggleManual(idx);
  });

  elCalMinus.addEventListener('click', function () { setA4(state.a4 - 1); });
  elCalPlus.addEventListener('click', function () { setA4(state.a4 + 1); });
  elCalValue.addEventListener('click', function () { setA4(CAL_DEFAULT); });

  elMicBtn.addEventListener('click', function () {
    if (state.running) stopMic(false);
    else startMic();
  });

  elRefBtn.addEventListener('click', function () {
    toggleReference();
  });

  // ------------------------------------------------------------------ init

  window.onerror = function (message) {
    try { reportUnexpectedError(String(message || '스크립트 오류')); } catch (e) { /* ignore */ }
    return false;
  };
  window.addEventListener('unhandledrejection', function (ev) {
    try {
      var r = ev && ev.reason;
      var m = r ? (r.message || String(r)) : '알 수 없는 오류';
      reportUnexpectedError(m);
    } catch (e) { /* ignore */ }
  });

  function init() {
    loadSettings();
    buildPresetChips();
    buildStrings();
    resetSession();
    updateStaticUI();
    updateMicUI();

    ledCanvasCtx = elLedCanvas.getContext('2d');
    strobeCanvasCtx = elStrobeCanvas.getContext('2d');
    layoutLED();
    layoutStrobe();

    if (window.ResizeObserver) {
      var ro = new ResizeObserver(function () {
        layoutLED();
        layoutStrobe();
      });
      ro.observe(elLedWrap);
      ro.observe(elStrobeWrap);
    }
    window.addEventListener('resize', function () {
      layoutLED();
      layoutStrobe();
    });
    window.addEventListener('orientationchange', function () {
      window.setTimeout(function () {
        layoutLED();
        layoutStrobe();
      }, 250);
    });
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', function () { stopReference(); });

    if ('serviceWorker' in navigator) {
      window.addEventListener('load', function () {
        navigator.serviceWorker.register('sw.js').catch(function () {});
      });
    }

    window.requestAnimationFrame(frame);
  }

  init();

})();
