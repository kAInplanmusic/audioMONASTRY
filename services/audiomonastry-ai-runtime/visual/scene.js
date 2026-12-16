// GENERIERT von scripts/build-vis-scene.mjs aus services/audiomonastry-ai-runtime/visual-src/podScene.ts - nicht von Hand aendern.
"use strict";
(() => {
  // src/core/transport/browserWebSocket.ts
  function openBrowserWebSocket(url) {
    return new WebSocket(url);
  }

  // src/core/visual/audioReactive.ts
  function clamp(value, min, max) {
    if (!Number.isFinite(value)) return min;
    return value < min ? min : value > max ? max : value;
  }
  function clamp01(value) {
    return clamp(value, 0, 1);
  }
  function wrap360(deg) {
    if (!Number.isFinite(deg)) return 0;
    const wrapped = deg % 360;
    return wrapped < 0 ? wrapped + 360 : wrapped;
  }
  function normalizeFeatures(raw) {
    return {
      bass: clamp01(raw.bass ?? 0),
      mid: clamp01(raw.mid ?? 0),
      treble: clamp01(raw.treble ?? 0),
      rms: clamp01(raw.rms ?? 0),
      onset: clamp01(raw.onset ?? 0),
      energy: clamp01(raw.energy ?? 0),
      bpm: Math.max(0, Number.isFinite(raw.bpm) ? raw.bpm : 0),
      ...Number.isFinite(raw.beatPhase) ? { beatPhase: wrap01(raw.beatPhase) } : {},
      ...Number.isFinite(raw.barPhase) ? { barPhase: wrap01(raw.barPhase) } : {},
      ...Number.isFinite(raw.melodyPitch) ? { melodyPitch: wrap01(raw.melodyPitch) } : {},
      ...Number.isFinite(raw.melodyStrength) ? { melodyStrength: clamp01(raw.melodyStrength) } : {},
      ...Number.isFinite(raw.melodyOnset) ? { melodyOnset: clamp01(raw.melodyOnset) } : {},
      ...Number.isFinite(raw.melodyContour) ? { melodyContour: Math.max(-1, Math.min(1, raw.melodyContour)) } : {},
      ...Array.isArray(raw.chroma) && raw.chroma.length === 12 && raw.chroma.every(Number.isFinite) ? { chroma: raw.chroma.map((v) => clamp01(v)) } : {}
    };
  }
  function melodyHue(baseHue, f) {
    if (f.melodyPitch === void 0 || !f.melodyStrength) return baseHue;
    const target = f.melodyPitch * 360;
    const delta = (target - baseHue + 540) % 360 - 180;
    return wrap360(baseHue + delta * Math.min(1, f.melodyStrength * 0.8));
  }
  function wrap01(value) {
    const wrapped = value - Math.floor(value);
    return wrapped >= 1 ? 0 : wrapped;
  }
  function deriveEnergy(features) {
    if (features.energy > 0) return features.energy;
    const mean = (features.bass + features.mid + features.treble) / 3;
    return clamp01(Math.max(mean, features.rms * 0.9));
  }
  function mapAudioToParams(features, preset, timeSeconds) {
    const f = normalizeFeatures(features);
    const energy = deriveEnergy(f);
    const m = preset.motion;
    const t = Number.isFinite(timeSeconds) ? timeSeconds : 0;
    const rotation = wrap360(m.baseSpin * t + f.treble * m.trebleSpin * t + f.onset * 8);
    const zoom = clamp(preset.base.zoom * (1 + f.bass * 0.6 + f.onset * 0.2), 0.05, 8);
    const warp = clamp01(f.mid * m.warp + f.bass * 0.3);
    const baseHue = wrap360(preset.palette.hueBase + energy * m.hueSpeed * t + f.mid * 30);
    const hue = melodyHue(baseHue, f);
    const flow = clamp(m.flow * (0.2 + energy * 2.2), 0, 8);
    const brightness = clamp01(0.15 + f.rms * 0.9 + f.onset * 0.25);
    const contrast = clamp01(0.55 + f.treble * 0.6);
    const displacement = clamp01(f.bass * 0.85 + f.onset * 0.5);
    const glow = clamp01(preset.base.glow + f.rms * 0.5 + f.onset * 0.4);
    const symmetry = Math.max(1, Math.round(preset.base.symmetry));
    return { zoom, rotation, warp, hue, flow, brightness, contrast, displacement, glow, symmetry };
  }
  function blendParams(a, b, t) {
    const k = clamp01(t);
    if (k <= 0) return { ...a };
    if (k >= 1) return { ...b };
    const lerp2 = (x, y) => x + (y - x) * k;
    return {
      zoom: lerp2(a.zoom, b.zoom),
      rotation: lerp2(a.rotation, b.rotation),
      warp: lerp2(a.warp, b.warp),
      hue: lerp2(a.hue, b.hue),
      flow: lerp2(a.flow, b.flow),
      brightness: lerp2(a.brightness, b.brightness),
      contrast: lerp2(a.contrast, b.contrast),
      displacement: lerp2(a.displacement, b.displacement),
      glow: lerp2(a.glow, b.glow),
      symmetry: k < 0.5 ? a.symmetry : b.symmetry
    };
  }

  // src/core/visual/layerRoles.ts
  var clamp012 = (value) => Math.min(1, Math.max(0, value));
  function applyLayerRole(features, kind) {
    if (kind === "clip") {
      return { ...features, bass: clamp012(features.bass * 1.15), mid: features.mid * 0.7, treble: features.treble * 0.5, onset: features.onset * 0.4 };
    }
    if (kind === "image" && features.melodyStrength !== void 0) {
      const rising = Math.max(0, features.melodyContour ?? 0);
      return {
        ...features,
        bass: features.bass * 0.5,
        mid: clamp012(features.melodyStrength * 1.2),
        treble: clamp012(features.treble * 0.6 + rising * 0.5),
        onset: clamp012(features.melodyOnset ?? 0)
      };
    }
    if (kind === "image") {
      return { ...features, bass: features.bass * 0.5, mid: clamp012(features.mid * 1.25), treble: clamp012(features.treble * 1.2), onset: features.onset * 0.6 };
    }
    return features;
  }

  // src/core/visual/visualPresets.ts
  var VISUAL_PRESETS = [
    {
      id: "fractal",
      label: "Fractal Dive",
      description: "Unendlicher Zoom durch ein selbst\xE4hnliches Feld, Bass \xF6ffnet die Tiefe.",
      palette: { colors: [[0.02, 0.02, 0.08], [0.1, 0.35, 0.9], [0.9, 0.3, 0.7], [1, 0.95, 0.7]], hueBase: 220 },
      motion: { baseSpin: 2, trebleSpin: 14, warp: 0.35, hueSpeed: 26, flow: 0.5 },
      base: { zoom: 0.6, glow: 0.5, saturation: 0.9, symmetry: 1 }
    },
    {
      id: "plasma",
      label: "Plasma Fields",
      description: "Flie\xDFende Farbfelder, die mit den Mitten atmen.",
      palette: { colors: [[0.05, 0, 0.15], [0.9, 0.15, 0.5], [0.2, 0.8, 0.9], [0.95, 0.9, 0.3]], hueBase: 300 },
      motion: { baseSpin: 6, trebleSpin: 8, warp: 0.6, hueSpeed: 40, flow: 0.7 },
      base: { zoom: 0.5, glow: 0.6, saturation: 1, symmetry: 1 }
    },
    {
      id: "starfield",
      label: "Galaxies & Planets",
      description: "Sternenfeld mit Nebeln und Planetenbahnen; Onsets lassen Sterne aufblitzen.",
      palette: { colors: [[0, 0, 0.03], [0.15, 0.2, 0.6], [0.7, 0.5, 0.9], [1, 1, 1]], hueBase: 240 },
      motion: { baseSpin: 0.6, trebleSpin: 3, warp: 0.15, hueSpeed: 12, flow: 0.9 },
      base: { zoom: 0.8, glow: 0.7, saturation: 0.8, symmetry: 1 }
    },
    {
      id: "particles",
      label: "Particle Storm",
      description: "Partikelsturm, Geschwindigkeit und Streuung folgen der Energie.",
      palette: { colors: [[0.02, 0.02, 0.05], [0.2, 0.9, 0.6], [0.9, 0.7, 0.2], [1, 1, 1]], hueBase: 160 },
      motion: { baseSpin: 4, trebleSpin: 22, warp: 0.25, hueSpeed: 20, flow: 1.6 },
      base: { zoom: 0.4, glow: 0.55, saturation: 0.95, symmetry: 1 }
    },
    {
      id: "geometry",
      label: "Impossible Geometry",
      description: "Rotierende Gitter und unm\xF6gliche K\xF6rper; Mitten verzerren die Kanten.",
      palette: { colors: [[0.03, 0.03, 0.05], [0.85, 0.85, 0.9], [0.2, 0.6, 0.8], [0.9, 0.4, 0.2]], hueBase: 200 },
      motion: { baseSpin: 9, trebleSpin: 10, warp: 0.5, hueSpeed: 8, flow: 0.4 },
      base: { zoom: 0.7, glow: 0.35, saturation: 0.6, symmetry: 4 }
    },
    {
      id: "liquid",
      label: "Water & Ice",
      description: "Wasseroberfl\xE4che/Reflexe; Bass macht Wellen, H\xF6hen funkeln.",
      palette: { colors: [[0, 0.05, 0.12], [0.1, 0.5, 0.8], [0.6, 0.95, 1], [1, 1, 1]], hueBase: 190 },
      motion: { baseSpin: 1, trebleSpin: 6, warp: 0.7, hueSpeed: 10, flow: 0.6 },
      base: { zoom: 0.55, glow: 0.5, saturation: 0.85, symmetry: 1 }
    },
    {
      id: "inferno",
      label: "Fire & Lightning",
      description: "Feuer- und Blitzfeld; Onsets z\xFCnden Entladungen.",
      palette: { colors: [[0.05, 0, 0], [0.9, 0.2, 0], [1, 0.7, 0.1], [1, 1, 0.85]], hueBase: 20 },
      motion: { baseSpin: 3, trebleSpin: 18, warp: 0.8, hueSpeed: 14, flow: 1.2 },
      base: { zoom: 0.5, glow: 0.75, saturation: 1, symmetry: 1 }
    },
    {
      id: "gradient",
      label: "Color Gradients",
      description: "Ruhige, weiche Farbverl\xE4ufe \u2013 ideal f\xFCr Ambient/Intro.",
      palette: { colors: [[0.05, 0.02, 0.1], [0.3, 0.4, 0.9], [0.9, 0.5, 0.6], [1, 0.95, 0.8]], hueBase: 330 },
      motion: { baseSpin: 1.5, trebleSpin: 3, warp: 0.3, hueSpeed: 18, flow: 0.3 },
      base: { zoom: 0.6, glow: 0.4, saturation: 0.9, symmetry: 1 }
    },
    {
      id: "neongrid",
      label: "Industrial Grid",
      description: "Neon-Gitter, d\xFCster/industriell; Bass pumpt das Raster.",
      palette: { colors: [[0.02, 0, 0.03], [0.1, 0.9, 0.95], [0.95, 0.1, 0.6], [1, 1, 1]], hueBase: 285 },
      motion: { baseSpin: 5, trebleSpin: 12, warp: 0.2, hueSpeed: 24, flow: 1.1 },
      base: { zoom: 0.65, glow: 0.6, saturation: 1, symmetry: 2 }
    },
    {
      id: "psy",
      label: "Psychedelic",
      description: "Hypnotische Fraktal-/Kaleidoskop-Muster, stark farbverschiebend.",
      palette: { colors: [[0.08, 0, 0.12], [0.95, 0.2, 0.8], [0.2, 0.95, 0.6], [1, 0.9, 0.2]], hueBase: 60 },
      motion: { baseSpin: 12, trebleSpin: 30, warp: 0.9, hueSpeed: 70, flow: 0.8 },
      base: { zoom: 0.45, glow: 0.7, saturation: 1, symmetry: 6 }
    },
    {
      id: "noir",
      label: "Film Noir",
      description: "Strenges Schwarz-Wei\xDF mit Regen/Schatten \u2013 nur wenige Akzentfarben.",
      palette: { colors: [[0, 0, 0], [0.25, 0.25, 0.28], [0.75, 0.75, 0.78], [1, 1, 1]], hueBase: 210 },
      motion: { baseSpin: 0.8, trebleSpin: 4, warp: 0.18, hueSpeed: 4, flow: 0.5 },
      base: { zoom: 0.7, glow: 0.25, saturation: 0.1, symmetry: 1 }
    },
    {
      id: "wireframe",
      label: "Wireframe",
      description: "Reine Linien/Kanten (Strichm\xE4nnchen-Look) auf dunklem Grund.",
      palette: { colors: [[0.02, 0.02, 0.04], [0.4, 0.9, 1], [0.9, 0.9, 0.9], [1, 0.6, 0.2]], hueBase: 180 },
      motion: { baseSpin: 7, trebleSpin: 14, warp: 0.4, hueSpeed: 10, flow: 0.6 },
      base: { zoom: 0.6, glow: 0.3, saturation: 0.4, symmetry: 3 }
    }
  ];
  function presetById(id) {
    return VISUAL_PRESETS.find((p) => p.id === id) ?? VISUAL_PRESETS[0];
  }
  var VISUAL_PRESET_IDS = VISUAL_PRESETS.map((p) => p.id);

  // src/core/visual/canvasRenderer.ts
  function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
      a = a + 1831565813 >>> 0;
      let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  // src/visuals/visualDirector.ts
  var DIRECTOR_DEFAULTS = {
    minDwellS: 3,
    onsetThreshold: 0.6,
    energyJump: 0.3,
    maxSceneS: 24,
    repeatWindow: 3
  };
  function energyFitWeight(entryEnergy, energy) {
    switch (entryEnergy) {
      case "ruhig":
        return 1.6 - energy * 0.8;
      // 1.6 (ruhig) → 0.8 (hart)
      case "hart":
        return 0.7 + energy * 0.9;
      // 0.7 (ruhig) → 1.6 (hart)
      // 'mittel' und unbekannt (eigene Bilder/Clips ohne Pool-Metadaten): neutral.
      default:
        return 1;
    }
  }
  function moodFitWeight(mood, lastMood) {
    if (mood == null || lastMood === null) return 1;
    return mood === lastMood ? 0.35 : 1;
  }
  function pickNextScene(pool, state2, features, opts) {
    if (pool.length === 0) return -1;
    if (pool.length === 1) return 0;
    const rng = mulberry32(state2.seed + state2.transitions * 7919);
    const energy = Number.isFinite(features.energy) ? Math.max(0, Math.min(1, features.energy)) : 0;
    const window2 = Math.max(1, Math.floor(opts.repeatWindow));
    const recent = (state2.recent && state2.recent.length > 0 ? state2.recent : [state2.index]).slice(-window2);
    const locked = new Set(recent);
    const fit = (entry, i) => locked.has(i) ? 0 : energyFitWeight(entry.energy, energy) * moodFitWeight(entry.mood, state2.lastMood);
    let weights = pool.map(fit);
    let total = weights.reduce((sum, w) => sum + w, 0);
    if (total <= 0) {
      weights = pool.map(
        (entry, i) => i === state2.index ? 0 : energyFitWeight(entry.energy, energy) * moodFitWeight(entry.mood, state2.lastMood)
      );
      total = weights.reduce((sum, w) => sum + w, 0);
    }
    if (total <= 0) return (state2.index + 1) % pool.length;
    let roll = rng() * total;
    for (let i = 0; i < pool.length; i += 1) {
      roll -= weights[i];
      if (roll <= 0) return i;
    }
    return (state2.index + 1) % pool.length;
  }

  // src/core/visual/showOrchestrator.ts
  var QUANTIZE_MAX_WAIT_S = 4;
  var SHOW_DEFAULTS = {
    minDwellS: 4,
    fadeS: 0.8,
    onsetThreshold: 0.72,
    energyJump: 0.35,
    maxSceneS: 30,
    repeatWindow: DIRECTOR_DEFAULTS.repeatWindow,
    quantize: "off"
  };
  function resolve(opts) {
    return { ...SHOW_DEFAULTS, ...opts ?? {} };
  }
  function trimRecent(recent, window2) {
    const w = Math.max(0, Math.floor(window2));
    if (w <= 0) return [];
    return recent.slice(-w);
  }
  function effectiveDurationS(scene, opts) {
    const o = resolve(opts);
    const wanted = scene.durationS > 0 ? scene.durationS : o.maxSceneS;
    const clipLimit = scene.kind === "clip" && typeof scene.mediaDurationS === "number" && scene.mediaDurationS > 0 ? scene.mediaDurationS : Number.POSITIVE_INFINITY;
    return Math.max(1, Math.min(wanted, clipLimit, o.maxSceneS));
  }
  function showTotalDurationS(scenes2, opts) {
    return scenes2.reduce((sum, scene) => sum + effectiveDurationS(scene, opts), 0);
  }
  function createShowState(index = 0, nowMs = 0, energyRef = 0, seed) {
    return {
      index,
      startedAtMs: nowMs,
      transitions: 0,
      energyRef,
      ...seed === void 0 ? {} : { seed },
      lastMood: null,
      recent: [index]
    };
  }
  function nextSceneIndex(index, sceneCount) {
    if (sceneCount <= 0) return -1;
    return (index + 1) % sceneCount;
  }
  function chooseNextIndex(state2, scenes2, features, index, o) {
    if (typeof o.seed !== "number" || !Number.isFinite(o.seed)) {
      return { index: nextSceneIndex(index, scenes2.length), recent: [], lastMood: null };
    }
    const recent = trimRecent(
      state2.recent && state2.recent.length > 0 ? state2.recent : [index],
      o.repeatWindow
    );
    const directorState = {
      seed: o.seed,
      index,
      startedAtMs: state2.startedAtMs,
      energyRef: state2.energyRef,
      // Stimmung der laufenden Szene ist der Bezug für die Rotation.
      lastMood: scenes2[index]?.mood ?? state2.lastMood ?? null,
      transitions: state2.transitions,
      recent
    };
    const directorOpts = {
      minDwellS: o.minDwellS,
      onsetThreshold: o.onsetThreshold,
      energyJump: o.energyJump,
      maxSceneS: o.maxSceneS,
      repeatWindow: o.repeatWindow
    };
    const next = pickNextScene(scenes2, directorState, features, directorOpts);
    return {
      index: next,
      recent: trimRecent([...recent, next], o.repeatWindow),
      lastMood: scenes2[next]?.mood ?? null
    };
  }
  function tickShow(state2, scenes2, features, nowMs, opts) {
    const o = resolve(opts);
    const totalS = showTotalDurationS(scenes2, o);
    if (scenes2.length === 0) {
      return { state: state2, sceneIndex: -1, advanced: false, reason: null, fade: 1, elapsedS: 0, totalS };
    }
    const index = Math.min(Math.max(state2.index, 0), scenes2.length - 1);
    const scene = scenes2[index];
    const elapsedS = Math.max(0, (nowMs - state2.startedAtMs) / 1e3);
    const durationS = effectiveDurationS(scene, o);
    const energy = Number.isFinite(features.energy) ? features.energy : 0;
    let reason = null;
    if (elapsedS >= durationS) {
      reason = "duration";
    } else if (elapsedS >= o.minDwellS) {
      if (features.onset >= o.onsetThreshold) reason = "beat";
      else if (energy - state2.energyRef >= o.energyJump) reason = "energy";
    }
    const phase = o.quantize === "bar" ? features.barPhase : o.quantize === "beat" ? features.beatPhase : void 0;
    const phaseKnown = typeof phase === "number" && Number.isFinite(phase);
    const atBoundary = phaseKnown && state2.lastPhase !== void 0 && phase < state2.lastPhase - 0.5;
    if (reason && phaseKnown && !atBoundary && elapsedS < durationS + QUANTIZE_MAX_WAIT_S) reason = null;
    if (reason) {
      const chosen = chooseNextIndex(state2, scenes2, features, index, o);
      const nextState = {
        index: chosen.index,
        startedAtMs: nowMs,
        transitions: state2.transitions + 1,
        // Bezug für die nächste Szene neu setzen: „Anstieg seit Szenenbeginn“.
        energyRef: energy,
        ...phaseKnown ? { lastPhase: phase } : {},
        // MEDIA-2026-11-04-006: Regie-Zustand fortschreiben (Seed + Sperrfenster).
        ...typeof o.seed === "number" && Number.isFinite(o.seed) ? { seed: o.seed, recent: chosen.recent, lastMood: chosen.lastMood } : {}
      };
      return {
        state: nextState,
        sceneIndex: chosen.index,
        advanced: true,
        reason,
        // Beim Wechsel startet der Crossfade der neuen Szene bei 0.
        fade: o.fadeS > 0 ? 0 : 1,
        elapsedS: 0,
        totalS
      };
    }
    return {
      state: phaseKnown && state2.lastPhase !== phase ? { ...state2, lastPhase: phase } : state2,
      sceneIndex: index,
      advanced: false,
      reason: null,
      fade: o.fadeS > 0 ? Math.min(1, elapsedS / o.fadeS) : 1,
      elapsedS,
      totalS
    };
  }
  function showFade(state2, nowMs, opts) {
    const o = resolve(opts);
    if (o.fadeS <= 0) return 1;
    const elapsedS = Math.max(0, (nowMs - state2.startedAtMs) / 1e3);
    return Math.min(1, elapsedS / o.fadeS);
  }

  // src/core/visual/effects/registry.ts
  var EFFECTS = [
    { id: "edge", label: "Edge Detection", group: "stylize", stage: 30, drivers: { treble: 0.8, energy: 0.3 } },
    { id: "hexpixel", label: "Hexagon Pixelation", group: "mosaic", stage: 20, drivers: { bass: 0.6, energy: 0.4 } },
    { id: "voronoi", label: "Voronoi Glitch", group: "mosaic", stage: 20, drivers: { onset: 0.7, bass: 0.3 } },
    { id: "ascii", label: "ASCII (geometrisch)", group: "stylize", stage: 30, drivers: { mid: 0.5, energy: 0.3 } },
    { id: "triangulate", label: "Triangulate", group: "mosaic", stage: 20, drivers: { bass: 0.7, energy: 0.2 } },
    { id: "feedback", label: "Feedback-Schleife", group: "trail", stage: 40, drivers: { bass: 0.5, energy: 0.5 }, history: true },
    { id: "echo", label: "Echo Trace / Trails", group: "trail", stage: 41, drivers: { energy: 0.4, mid: 0.3 }, calm: true, history: true },
    { id: "pixelsort", label: "Pixel Sorting", group: "stylize", stage: 30, drivers: { mid: 0.5, onset: 0.3 } },
    { id: "cloner", label: "Linear Cloner", group: "geo", stage: 12, drivers: { bass: 0.4, onset: 0.5 } },
    { id: "cornertint", label: "Corner Color Tint", group: "post", stage: 52, drivers: { energy: 0.1 }, calm: true },
    { id: "contrast", label: "Bright/Contrast", group: "post", stage: 53, drivers: { onset: 0.5, treble: 0.4 } },
    { id: "dither", label: "Dithering", group: "stylize", stage: 30, drivers: { treble: 0.3, mid: 0.3 } },
    { id: "geoascii", label: "Geometric ASCII", group: "stylize", stage: 30, drivers: { mid: 0.6 } },
    { id: "glyph", label: "Text-ASCII (Glyph Atlas)", group: "stylize", stage: 30, drivers: { mid: 0.4, treble: 0.3 } },
    { id: "glitch", label: "Glitch", group: "post", stage: 58, drivers: { onset: 0.9 } },
    { id: "bloom", label: "Bloom", group: "post", stage: 50, drivers: { energy: 0.5 }, calm: true },
    { id: "noise", label: "Procedural Noise", group: "post", stage: 56, drivers: { treble: 0.4 }, calm: true },
    { id: "kaleido", label: "Kaleidoscope", group: "geo", stage: 11, drivers: { energy: 0.7, treble: 0.3 } },
    { id: "mirrorquad", label: "Mirror Quad", group: "geo", stage: 11, drivers: { energy: 0.5 } },
    { id: "halftone", label: "Dot Screen / Halftone", group: "stylize", stage: 30, drivers: { mid: 0.4, bass: 0.2 } },
    { id: "huerotate", label: "Hue Rotate", group: "post", stage: 54, drivers: { mid: 0.5 }, calm: true },
    { id: "delayrgb", label: "Delay RGB", group: "post", stage: 55, drivers: { bass: 0.5, onset: 0.3 }, history: true },
    { id: "twitch", label: "Twitch", group: "geo", stage: 10, drivers: { onset: 0.8 } },
    { id: "distort", label: "Distortion / Noise Distort", group: "geo", stage: 10, drivers: { bass: 0.4, mid: 0.5 }, calm: true },
    { id: "rgbsplit", label: "RGB Split", group: "post", stage: 51, drivers: { onset: 0.7, bass: 0.4 } }
  ];
  var EFFECT_IDS = EFFECTS.map((e) => e.id);
  var BY_ID = new Map(EFFECTS.map((e) => [e.id, e]));
  function effectById(id) {
    return BY_ID.get(id);
  }
  function orderPicks(picks) {
    const seen = /* @__PURE__ */ new Set();
    const out = [];
    for (const pick of picks) {
      const def = BY_ID.get(pick.id);
      if (!def || seen.has(pick.id) || !(pick.amount > 0)) continue;
      seen.add(pick.id);
      out.push({ id: pick.id, amount: Math.min(1, pick.amount) });
    }
    return out.sort((a, b) => BY_ID.get(a.id).stage - BY_ID.get(b.id).stage);
  }
  var DIRECTOR_DEFAULTS2 = { max: 3, seed: 0, minDwellS: 3 };
  function createDirector() {
    return { picks: [], sinceMs: 0, sceneKey: "" };
  }
  function hash(seed, text, index) {
    let h = 2166136261 ^ (seed | 0);
    const s = text + "#" + index;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0) % 1e4 / 1e4;
  }
  function drive(def, f) {
    let sum = 0;
    let weight = 0;
    for (const [key, w] of Object.entries(def.drivers)) {
      sum += w * Math.max(0, Math.min(1, f[key]));
      weight += w;
    }
    return weight > 0 ? sum / weight : 0;
  }
  function select(f, sceneKey, o) {
    const energy = Math.max(0, Math.min(1, f.energy));
    const scored = EFFECTS.map((def, i) => {
      const calmBonus = def.calm && energy < 0.35 ? 0.3 : 0;
      return { def, score: drive(def, f) + calmBonus + 0.55 * hash(o.seed, sceneKey, i) };
    }).sort((a, b) => b.score - a.score);
    const limit = Math.max(1, Math.min(4, Math.round(o.max)));
    const count = Math.max(1, Math.min(limit, 1 + Math.round(energy * (limit - 1))));
    const chosen = [];
    const used = /* @__PURE__ */ new Set();
    for (const { def } of scored) {
      if (chosen.length >= count) break;
      if ((def.group === "mosaic" || def.group === "stylize") && (used.has("mosaic") || used.has("stylize"))) continue;
      if (def.group === "trail" && used.has("trail")) continue;
      chosen.push(def.id);
      used.add(def.group);
    }
    return chosen;
  }
  function directEffects(state2, features, nowMs, sceneKey, options = {}) {
    const o = { ...DIRECTOR_DEFAULTS2, ...options };
    const dwellS = (nowMs - state2.sinceMs) / 1e3;
    const sceneChanged = sceneKey !== state2.sceneKey;
    const beat = features.onset >= 0.8 && dwellS >= o.minDwellS;
    let next = state2;
    if (state2.picks.length === 0 || sceneChanged || beat || dwellS >= 12) {
      next = { picks: select(features, sceneKey, o), sinceMs: nowMs, sceneKey };
    }
    const picks = next.picks.map((id) => {
      const def = BY_ID.get(id);
      return { id, amount: Math.max(0.25, Math.min(1, 0.25 + 0.75 * drive(def, features))) };
    });
    return { state: next, picks: orderPicks(picks) };
  }

  // src/core/visual/visRng.ts
  function hashU32(seed, text) {
    let h = (2166136261 ^ (seed | 0)) >>> 0;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    h ^= h >>> 16;
    h = Math.imul(h, 2246822507) >>> 0;
    h ^= h >>> 13;
    h = Math.imul(h, 3266489909) >>> 0;
    h ^= h >>> 16;
    return h >>> 0;
  }
  function hash01(seed, text) {
    return hashU32(seed, text) / 4294967296;
  }
  function mulberry322(seed) {
    let a = seed >>> 0;
    return () => {
      a = a + 1831565813 >>> 0;
      let t = a;
      t = Math.imul(t ^ t >>> 15, t | 1);
      t ^= t + Math.imul(t ^ t >>> 7, t | 61);
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  function pickWeighted(items, r) {
    let total = 0;
    for (const [, w] of items) total += Math.max(0, w);
    if (!(total > 0)) return items[0][0];
    let x = r * total;
    for (const [item, w] of items) {
      x -= Math.max(0, w);
      if (x < 0) return item;
    }
    return items[items.length - 1][0];
  }
  var clamp013 = (v) => Number.isFinite(v) ? v < 0 ? 0 : v > 1 ? 1 : v : 0;
  var smoothstep = (a, b, x) => {
    const t = clamp013((x - a) / (b - a || 1));
    return t * t * (3 - 2 * t);
  };

  // src/core/visual/clipRepeat.ts
  var createClipAction = () => ({ mode: "play", rate: 1, seekTo: Number.NaN, pause: false, division: 0 });
  var EVENT_CHANCE = { build: 0.15, trance: 0.15, peak: 0.35, release: 0.05 };
  var MIN_GAP_BEATS = 8;
  var DIV_WEIGHTS = {
    build: [[4, 3], [8, 1], [16, 0]],
    trance: [[4, 2], [8, 2], [16, 1]],
    peak: [[4, 1], [8, 3], [16, 3]],
    release: [[4, 3], [8, 1], [16, 0]]
  };
  function coupledRate(bpm, clipBpm = 120) {
    if (!(bpm > 0) || !(clipBpm > 0)) return 1;
    let r = bpm / clipBpm;
    let guard = 0;
    while (r < 0.75 && guard++ < 6) r *= 2;
    while (r > 1.5 && guard++ < 12) r /= 2;
    return r;
  }
  var ClipRepeat = class {
    constructor(seed) {
      this.seed = seed;
      this.rate = 1;
      this.lastS = -1;
      this.beat = 0;
      this.lastBeatPhase = -1;
      this.beatsSinceEvent = MIN_GAP_BEATS;
      this.mode = "play";
      this.anchorS = 0;
      this.startedBeat = 0;
      this.lenBeats = 0;
      this.division = 8;
      this.startedS = 0;
      this.lastK = -1;
      this.sceneKey = "";
      this.eventIndex = 0;
      /** Zählt Ereignisse (Tests/Diagnose). */
      this.events = 0;
    }
    /**
     * `clipPosS` = aktuelle Videoposition; `bpm` aus den Features. Schreibt in `out` (wiederverwendet).
     * Ereignisse beginnen nur auf Taktbeginn (jeder 4. Schlag), und nur mit bekannter Schlagphase.
     */
    step(f, timeS, phaseId, sceneKey, clipPosS, out, clipBpm = 120) {
      const dt = this.lastS < 0 ? 0 : Math.min(0.5, Math.max(0, timeS - this.lastS));
      this.lastS = timeS;
      out.seekTo = Number.NaN;
      out.pause = false;
      out.division = 0;
      let target = coupledRate(f.bpm, clipBpm);
      if (phaseId === "release") target = Math.max(0.25, target * 0.5);
      this.rate += (target - this.rate) * (1 - Math.exp(-dt / 0.8));
      out.rate = this.rate;
      if (sceneKey !== this.sceneKey) {
        this.sceneKey = sceneKey;
        this.mode = "play";
        this.beatsSinceEvent = MIN_GAP_BEATS;
      }
      let beatEdge = false;
      if (typeof f.beatPhase === "number" && Number.isFinite(f.beatPhase)) {
        if (this.lastBeatPhase >= 0 && f.beatPhase < this.lastBeatPhase - 0.5) {
          this.beat += 1;
          this.beatsSinceEvent += 1;
          beatEdge = true;
        }
        this.lastBeatPhase = f.beatPhase;
      }
      const beatLenS = 60 / (f.bpm > 0 ? f.bpm : 120);
      if (this.mode === "play") {
        if (beatEdge && this.beat % 4 === 0 && this.beatsSinceEvent >= MIN_GAP_BEATS && Number.isFinite(clipPosS)) {
          const rng = mulberry322(hashU32(this.seed, `clip|${sceneKey}|${this.eventIndex++}`));
          if (rng() < (EVENT_CHANCE[phaseId] ?? 0.15) * (0.5 + hash01(this.seed, "clip-affinity|" + sceneKey))) {
            const freeze = rng() < 0.3;
            this.mode = freeze ? "freeze" : "stutter";
            this.anchorS = clipPosS;
            this.startedBeat = this.beat;
            this.startedS = timeS;
            this.lastK = -1;
            this.lenBeats = freeze ? rng() < 0.5 ? 1 : 2 : rng() < 0.5 ? 2 : 4;
            this.division = pickWeighted(DIV_WEIGHTS[phaseId] ?? DIV_WEIGHTS.trance, rng());
            this.events += 1;
          }
        }
      } else {
        const done = beatEdge && this.beat - this.startedBeat >= this.lenBeats;
        if (done) {
          out.seekTo = this.anchorS + (timeS - this.startedS) * this.rate;
          this.mode = "play";
          this.beatsSinceEvent = 0;
        }
      }
      out.mode = this.mode;
      if (this.mode === "freeze") {
        out.pause = true;
        if (this.lastK < 0) {
          this.lastK = 0;
          out.seekTo = this.anchorS;
        }
      } else if (this.mode === "stutter") {
        const segS = beatLenS * 4 / this.division;
        const k = Math.floor((timeS - this.startedS) / Math.max(0.01, segS));
        out.division = this.division;
        if (k !== this.lastK) {
          this.lastK = k;
          out.seekTo = this.anchorS;
        }
      }
      return out;
    }
  };
  function applyClipAction(video, a) {
    if (Math.abs(video.playbackRate - a.rate) > 0.01) video.playbackRate = Math.min(4, Math.max(0.0625, a.rate));
    if (a.pause) {
      if (!video.paused) video.pause();
    } else if (video.paused) {
      try {
        void video.play();
      } catch {
      }
    }
    if (Number.isFinite(a.seekTo)) {
      const d = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Number.POSITIVE_INFINITY;
      video.currentTime = Math.max(0, d === Number.POSITIVE_INFINITY ? a.seekTo : a.seekTo % d);
    }
  }

  // src/core/visual/layerBlend.ts
  var BLEND_MODES = ["normal", "add", "screen", "multiply", "difference", "overlay"];
  function blendIndex(mode) {
    return BLEND_MODES.indexOf(mode);
  }
  var MODE_WEIGHTS = {
    build: [["screen", 3], ["overlay", 3], ["add", 1], ["multiply", 1]],
    trance: [["overlay", 3], ["screen", 2], ["difference", 2], ["multiply", 1], ["add", 1]],
    peak: [["add", 3], ["screen", 2], ["difference", 3], ["overlay", 2]],
    release: [["multiply", 3], ["overlay", 2], ["screen", 1]]
  };
  var GHOST_CHANCE = { build: 0.35, trance: 0.45, peak: 0.6, release: 0.2 };
  var OPACITY_RANGE = {
    build: [0.2, 0.45],
    trance: [0.25, 0.5],
    peak: [0.3, 0.6],
    release: [0.15, 0.35]
  };
  var MAX_GHOST_OPACITY = 0.7;
  var RAMP_IN_S = 1.8;
  function planLayer(seed, sceneKey, phaseId) {
    const rng = mulberry322(hashU32(seed, `layer|${sceneKey}|${phaseId}`));
    const chance = GHOST_CHANCE[phaseId] ?? 0.3;
    const range = OPACITY_RANGE[phaseId] ?? [0.2, 0.45];
    const ghost = rng() < chance;
    const mode = pickWeighted(MODE_WEIGHTS[phaseId] ?? MODE_WEIGHTS.trance, rng());
    const opacity = range[0] + (range[1] - range[0]) * rng();
    return { ghost, mode: ghost ? mode : "normal", opacity };
  }
  function layerFrame(plan, fade, sinceFadeS, lift, out) {
    if (fade < 1) {
      out.mode = "normal";
      out.topOpacity = clamp013(1 - fade);
      out.needsPrevious = true;
      return out;
    }
    if (!plan.ghost) {
      out.mode = "normal";
      out.topOpacity = 0;
      out.needsPrevious = false;
      return out;
    }
    out.mode = plan.mode;
    out.topOpacity = Math.min(MAX_GHOST_OPACITY, plan.opacity * (0.85 + 0.3 * clamp013(lift))) * smoothstep(0, RAMP_IN_S, sinceFadeS);
    out.needsPrevious = true;
    return out;
  }
  var createLayerFrame = () => ({ mode: "normal", topOpacity: 0, needsPrevious: false });

  // src/core/visual/visModulation.ts
  var MOD_SOURCES = ["bass", "mid", "treble", "melody", "onset"];
  var LFO_SHAPES = ["sine", "tri", "smooth"];
  var PHASE_FEEL = {
    build: { attack: [0.04, 0.12], release: [0.4, 1.2], span: [0.35, 0.7], bars: [1, 2, 4] },
    trance: { attack: [0.03, 0.1], release: [0.3, 0.9], span: [0.4, 0.8], bars: [0.5, 1, 2] },
    peak: { attack: [0.01, 0.05], release: [0.12, 0.5], span: [0.55, 1], bars: [0.25, 0.5, 1] },
    release: { attack: [0.08, 0.2], release: [0.8, 1.6], span: [0.25, 0.55], bars: [2, 4] }
  };
  var lerp = (a, b, t) => a + (b - a) * t;
  function planModulation(seed, effectId, phaseId, sceneKey = "") {
    const feel = PHASE_FEEL[phaseId] ?? PHASE_FEEL.trance;
    const rng = mulberry322(hashU32(seed, `mod|${effectId}|${phaseId}|${sceneKey}`));
    const source = MOD_SOURCES[Math.floor(rng() * MOD_SOURCES.length)];
    const span = lerp(feel.span[0], feel.span[1], rng());
    const lo = lerp(0.1, 0.45, rng()) * (1 - span * 0.5);
    const hi = Math.min(1, lo + span);
    const kind = rng();
    const envWeight = kind < 0.35 ? 0.9 : kind < 0.65 ? 0.1 : 0.55;
    const lfoWeight = kind < 0.35 ? 0.1 : kind < 0.65 ? 0.9 : 0.4;
    return {
      source,
      attackS: lerp(feel.attack[0], feel.attack[1], rng()),
      releaseS: lerp(feel.release[0], feel.release[1], rng()),
      lo,
      hi,
      lfoBars: feel.bars[Math.floor(rng() * feel.bars.length)],
      lfoShape: LFO_SHAPES[Math.floor(rng() * LFO_SHAPES.length)],
      lfoPhase: rng(),
      envWeight,
      lfoWeight
    };
  }
  function modSourceValue(source, f) {
    switch (source) {
      case "bass":
        return f.bass;
      case "mid":
        return f.mid;
      case "treble":
        return f.treble;
      case "onset":
        return f.onset;
      case "melody":
        return f.melodyStrength === void 0 ? f.mid : Math.max(f.melodyOnset ?? 0, f.melodyStrength * 0.6);
    }
  }
  function lfoValue(shape, bars, phase, barPos, seed, salt) {
    const x = barPos / Math.max(0.01, bars) + phase;
    const frac = x - Math.floor(x);
    switch (shape) {
      case "sine":
        return 0.5 + 0.5 * Math.sin(2 * Math.PI * frac);
      case "tri":
        return frac < 0.5 ? frac * 2 : 2 - frac * 2;
      case "smooth": {
        const cycle = Math.floor(x);
        const a = hash01(seed, `${salt}|${cycle}`);
        const b = hash01(seed, `${salt}|${cycle + 1}`);
        const s = frac * frac * (3 - 2 * frac);
        return a + (b - a) * s;
      }
    }
  }
  var createBarClock = () => ({ count: 0, lastPhase: 0, hasPhase: false });
  function barPosition(clock, f, timeS) {
    if (typeof f.barPhase === "number" && Number.isFinite(f.barPhase)) {
      if (clock.hasPhase && f.barPhase < clock.lastPhase - 0.5) clock.count += 1;
      clock.lastPhase = f.barPhase;
      clock.hasPhase = true;
      return clock.count + f.barPhase;
    }
    clock.hasPhase = false;
    const bpm = f.bpm > 0 ? f.bpm : 120;
    return timeS * bpm / 240;
  }
  var ModulatorBank = class {
    constructor(seed) {
      this.seed = seed;
      this.slots = /* @__PURE__ */ new Map();
      this.lastTimeS = 0;
      this.clock = createBarClock();
      /** Letzter Takt-Wert (für Phasenwechsel-Tests). */
      this.barPos = 0;
    }
    /** Beginn eines Frames: Zeit/Takt fortschreiben. Gibt dt zurück. */
    begin(f, timeS) {
      const dt = Math.min(0.25, Math.max(0, timeS - this.lastTimeS));
      this.lastTimeS = timeS;
      this.barPos = barPosition(this.clock, f, timeS);
      return dt;
    }
    /** Neu planen, wenn Phase/Szene wechselt; die Hüllkurve läuft weiter (kein Sprung). */
    plan(effectId, phaseId, sceneKey) {
      const key = `${phaseId}|${sceneKey}`;
      let slot = this.slots.get(effectId);
      if (!slot) {
        slot = { plan: planModulation(this.seed, effectId, phaseId, sceneKey), env: 0, key };
        this.slots.set(effectId, slot);
      } else if (slot.key !== key) {
        slot.plan = planModulation(this.seed, effectId, phaseId, sceneKey);
        slot.key = key;
      }
      return slot.plan;
    }
    /** Moduliert die Stärke eines Effekts (0..1) für diesen Frame. */
    amount(effectId, f, dt) {
      const slot = this.slots.get(effectId);
      if (!slot) return 0.5;
      const p = slot.plan;
      const x = clamp013(modSourceValue(p.source, f));
      const tau = x > slot.env ? p.attackS : p.releaseS;
      slot.env += (x - slot.env) * (1 - Math.exp(-dt / Math.max(1e-3, tau)));
      const lfo = lfoValue(p.lfoShape, p.lfoBars, p.lfoPhase, this.barPos, this.seed, effectId);
      const m = clamp013(p.envWeight * slot.env + p.lfoWeight * lfo + (1 - p.envWeight - p.lfoWeight) * 0.5);
      return p.lo + (p.hi - p.lo) * m;
    }
  };

  // src/core/visual/phaseDetector.ts
  var STATE_TO_PHASE = {
    build: "build",
    drop: "peak",
    breakdown: "release",
    release: "trance"
  };
  var MIN_HOLD_S = { build: 6, drop: 8, breakdown: 6, release: 8 };
  var CONFIRM_S = { build: 1.5, drop: 0.5, breakdown: 1.5, release: 1.5 };
  var MAX_WAIT_S = 4;
  var MAX_DROP_S = 90;
  var SILENCE_ENERGY = 0.03;
  var PhaseDetector = class {
    constructor() {
      this.state = "build";
      this.sinceS = 0;
      this.lastS = -1;
      this.init = false;
      this.fastE = 0;
      this.midE = 0;
      this.slowE = 0;
      this.bassF = 0;
      this.bassS = 0;
      this.lowT = 0;
      this.riseT = 0;
      this.fallT = 0;
      this.cand = null;
      this.candSinceS = 0;
      this.lastBar = -1;
      this.clock = createBarClock();
      this.result = { state: "build", phaseId: STATE_TO_PHASE.build, changed: false, heldS: 0 };
    }
    /** Ein Schritt pro Frame. Gibt das wiederverwendete Ergebnisobjekt zurück. */
    step(f, timeS) {
      const r = this.result;
      r.changed = false;
      if (!Number.isFinite(timeS)) return r;
      if (!this.init) {
        this.init = true;
        this.lastS = timeS;
        this.sinceS = timeS;
        this.lastBar = Math.floor(barPosition(this.clock, f, timeS));
        const e0 = deriveEnergy(f);
        this.fastE = this.midE = this.slowE = e0;
        this.bassF = this.bassS = f.bass;
        return r;
      }
      const dt = timeS - this.lastS;
      if (!(dt > 0)) return r;
      const dtc = Math.min(dt, 0.5);
      const e = deriveEnergy(f);
      const a = (tau) => 1 - Math.exp(-dtc / tau);
      this.fastE += (e - this.fastE) * a(0.5);
      this.midE += (e - this.midE) * a(3);
      this.slowE += (e - this.slowE) * a(14);
      this.bassF += (f.bass - this.bassF) * a(0.4);
      this.bassS += (f.bass - this.bassS) * a(10);
      this.lastS = timeS;
      if (this.bassF < 0.2) this.lowT += dtc;
      else if (this.bassF > 0.35) this.lowT = 0;
      if (this.fastE > this.midE + 0.02 && this.fastE > 0.1) this.riseT += dtc;
      else if (this.fastE < this.midE - 0.02) this.riseT = 0;
      if (this.fastE < this.slowE * 0.7) this.fallT += dtc;
      else if (this.fastE > this.slowE * 0.85) this.fallT = 0;
      const silent = this.fastE < SILENCE_ENERGY && this.midE < SILENCE_ENERGY;
      const dropCond = !silent && (this.bassF > 0.5 && this.fastE - this.slowE > 0.12 || this.bassF > 0.6 && this.bassF - this.bassS > 0.25);
      const breakdownCond = !silent && this.lowT >= 2.5;
      const riseCond = this.riseT >= 3 && this.bassF < 0.45;
      const held = timeS - this.sinceS;
      let next = null;
      switch (this.state) {
        case "build":
          next = dropCond ? "drop" : breakdownCond ? "breakdown" : null;
          break;
        case "drop":
          next = breakdownCond ? "breakdown" : this.fallT >= 3 || held >= MAX_DROP_S ? "release" : null;
          break;
        case "breakdown":
          next = dropCond ? "drop" : riseCond ? "build" : null;
          break;
        case "release":
          next = dropCond ? "drop" : breakdownCond ? "breakdown" : riseCond ? "build" : null;
          break;
      }
      if (next !== this.cand) {
        this.cand = next;
        this.candSinceS = timeS;
      }
      const bar = Math.floor(barPosition(this.clock, f, timeS));
      const boundary = bar !== this.lastBar;
      this.lastBar = bar;
      if (next && held >= MIN_HOLD_S[this.state] && timeS - this.candSinceS >= CONFIRM_S[next]) {
        const waited = timeS - this.candSinceS - CONFIRM_S[next];
        if (boundary || waited >= MAX_WAIT_S) {
          this.state = next;
          this.sinceS = timeS;
          this.cand = null;
          this.lowT = 0;
          this.riseT = 0;
          this.fallT = 0;
          r.changed = true;
        }
      }
      r.state = this.state;
      r.phaseId = STATE_TO_PHASE[this.state];
      r.heldS = timeS - this.sinceS;
      return r;
    }
  };

  // src/core/visual/visPalette.ts
  var CAMELOT_MAJOR = ["8B", "3B", "10B", "5B", "12B", "7B", "2B", "9B", "4B", "11B", "6B", "1B"];
  var CAMELOT_MINOR = ["5A", "12A", "7A", "2A", "9A", "4A", "11A", "6A", "1A", "8A", "3A", "10A"];
  var NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  var FLAT_TO_SHARP = { Db: "C#", Eb: "D#", Gb: "F#", Ab: "G#", Bb: "A#" };
  function parseKey(value) {
    const text = (value ?? "").trim();
    const cam = /^(\d{1,2})\s*([AaBb])$/.exec(text);
    if (cam) {
      const num = Number(cam[1]);
      return num >= 1 && num <= 12 ? { num, minor: cam[2].toUpperCase() === "A" } : null;
    }
    const name = /^([A-Ga-g])([#b]?)\s*(m|min|minor|maj|major)?$/.exec(text);
    if (!name) return null;
    let root = name[1].toUpperCase() + (name[2] ?? "");
    root = FLAT_TO_SHARP[root] ?? root;
    const idx = NOTES.indexOf(root);
    if (idx < 0) return null;
    const minor = name[3] === "m" || name[3] === "min" || name[3] === "minor";
    const camelot = (minor ? CAMELOT_MINOR : CAMELOT_MAJOR)[idx];
    return { num: Number(camelot.slice(0, -1)), minor };
  }
  function keyHue(key) {
    return (key.num - 1) * 30 % 360;
  }
  function hslToRgb(h, s, l) {
    const hh = (h % 360 + 360) % 360 / 60;
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(hh % 2 - 1));
    const m = l - c / 2;
    const [r, g, b] = hh < 1 ? [c, x, 0] : hh < 2 ? [x, c, 0] : hh < 3 ? [0, c, x] : hh < 4 ? [0, x, c] : hh < 5 ? [x, 0, c] : [c, 0, x];
    return [r + m, g + m, b + m];
  }
  function rgbToHsl(r, g, b) {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    const d = max - min;
    if (d < 1e-6) return [0, 0, l];
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    const h = max === r ? (g - b) / d % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [(h * 60 % 360 + 360) % 360, s, l];
  }
  function averageRgb(data, stride = 1) {
    let r = 0, g = 0, b = 0, n = 0;
    const step = Math.max(1, Math.floor(stride)) * 4;
    for (let i = 0; i + 3 < data.length; i += step) {
      if (data[i + 3] < 128) continue;
      const lum = (data[i] + data[i + 1] + data[i + 2]) / 765;
      if (lum < 0.06 || lum > 0.96) continue;
      r += data[i];
      g += data[i + 1];
      b += data[i + 2];
      n += 1;
    }
    return n > 0 ? [r / n / 255, g / n / 255, b / n / 255] : null;
  }
  function offsets(seed, salt) {
    const r = hash01(seed, `pal|${salt}`);
    return r < 0.34 ? [28, -28, 180] : r < 0.67 ? [120, 240, 60] : [150, 210, 30];
  }
  function paletteAround(hue, minor, seed, salt = "") {
    const s = minor ? 0.62 : 0.8;
    const l = minor ? 0.46 : 0.56;
    const [a, b, c] = offsets(seed, salt + hue);
    return [
      hslToRgb(hue, s, l),
      hslToRgb(hue + a, s * 0.95, l + 0.04),
      hslToRgb(hue + b, s * 0.9, l - 0.04),
      hslToRgb(hue + c, s * 0.8, l + 0.08)
    ];
  }
  function derivePalette(opts) {
    const key = parseKey(opts.key);
    if (key) {
      const hue = keyHue(key);
      const colors = paletteAround(hue, key.minor, opts.seed, "key");
      if (opts.cover) colors[3] = opts.cover.map((v) => clamp013(v));
      return { colors, hueBase: hue, source: "key" };
    }
    if (opts.cover) {
      const [h, s, l] = rgbToHsl(opts.cover[0], opts.cover[1], opts.cover[2]);
      if (s < 0.08) return null;
      return { colors: paletteAround(h, l < 0.45, opts.seed, "cover"), hueBase: h, source: "cover" };
    }
    return null;
  }
  function applyPalette(preset, palette) {
    if (!palette) return preset;
    return { ...preset, palette: { colors: palette.colors, hueBase: palette.hueBase } };
  }

  // src/core/visual/textLayer.ts
  var MAX_SLEW_PER_S = 0.65;
  var MAX_OPACITY = 0.92;
  var MIN_GAP_S = 30;
  var SECTION_CHANCE = 0.5;
  var INTRO_DELAY_S = 2;
  var sanitizeText = (value, max = 80) => typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";
  var createTextFrame = () => ({ opacity: 0, content: "title", anchor: 0, artist: "", title: "", hasLogo: false, revision: 0 });
  var TextLayerController = class {
    constructor(seed) {
      this.seed = seed;
      this.meta = { artist: "", title: "", hasLogo: false };
      this.visibleUntilS = -1;
      this.showing = false;
      this.nextAllowedS = 0;
      this.introAtS = Number.POSITIVE_INFINITY;
      this.lastS = -1;
      this.opacity = 0;
      this.shows = 0;
      this.frame = createTextFrame();
    }
    /** Neuer Track: Metadaten setzen und eine Einblendung kurz nach Trackstart vormerken. */
    setTrack(meta, timeS) {
      this.meta = { artist: sanitizeText(meta?.artist), title: sanitizeText(meta?.title), hasLogo: !!meta?.hasLogo };
      const any = !!(this.meta.artist || this.meta.title || this.meta.hasLogo);
      this.introAtS = any ? timeS + INTRO_DELAY_S : Number.POSITIVE_INFINITY;
      this.showing = false;
      this.visibleUntilS = -1;
      this.nextAllowedS = timeS;
      this.shows = 0;
      this.frame.revision += 1;
      this.frame.artist = this.meta.artist;
      this.frame.title = this.meta.title;
      this.frame.hasLogo = this.meta.hasLogo;
    }
    /** Abschnittswechsel (Phasenwechsel) – löst gelegentlich eine Einblendung aus. */
    onSection(timeS) {
      if (this.showing || timeS < this.nextAllowedS) return;
      if (!(this.meta.artist || this.meta.title || this.meta.hasLogo)) return;
      if (hash01(this.seed, `text-section|${this.shows}|${Math.floor(timeS)}`) < SECTION_CHANCE) this.start(timeS);
    }
    start(timeS) {
      const rng = mulberry322(hashU32(this.seed, `text|${this.shows}`));
      const options = [];
      if (this.meta.title) options.push(["title", 2]);
      if (this.meta.artist && this.meta.title) options.push(["artistTitle", 3]);
      if (this.meta.hasLogo) options.push(["logo", 1.5]);
      if (this.meta.hasLogo && this.meta.title) options.push(["logoTitle", 1]);
      if (options.length === 0) return;
      this.frame.content = pickWeighted(options, rng());
      this.frame.anchor = Math.floor(rng() * 5);
      this.frame.revision += 1;
      const duration = 6 + rng() * 4;
      this.showing = true;
      this.visibleUntilS = timeS + duration;
      this.shows += 1;
    }
    step(timeS) {
      const dt = this.lastS < 0 ? 0 : Math.min(0.5, Math.max(0, timeS - this.lastS));
      this.lastS = timeS;
      if (!this.showing && timeS >= this.introAtS) {
        this.introAtS = Number.POSITIVE_INFINITY;
        this.start(timeS);
      }
      if (this.showing && timeS >= this.visibleUntilS) {
        this.showing = false;
        this.nextAllowedS = timeS + MIN_GAP_S;
      }
      const target = this.showing ? MAX_OPACITY : 0;
      const maxStep = MAX_SLEW_PER_S * dt;
      const delta = target - this.opacity;
      this.opacity += Math.abs(delta) <= maxStep ? delta : Math.sign(delta) * maxStep;
      this.frame.opacity = MAX_OPACITY * smoothstep(0, MAX_OPACITY, clamp013(this.opacity));
      return this.frame;
    }
  };
  function layoutText(frame2, width, height) {
    const margin = Math.round(Math.min(width, height) * 0.06);
    const fontPx = Math.max(14, Math.round(height * 0.05));
    const lines = [];
    const withText = frame2.content !== "logo";
    if (withText) {
      if (frame2.content === "artistTitle" && frame2.artist) lines.push(frame2.artist);
      if (frame2.title) lines.push(frame2.title);
      if (lines.length === 0 && frame2.artist) lines.push(frame2.artist);
    }
    const wantsLogo = (frame2.content === "logo" || frame2.content === "logoTitle") && frame2.hasLogo;
    const logoH = wantsLogo ? Math.round(height * 0.09) : 0;
    const blockH = lines.length * Math.round(fontPx * 1.25) + (logoH ? logoH + Math.round(fontPx * 0.4) : 0);
    const right = frame2.anchor === 1 || frame2.anchor === 3;
    const top = frame2.anchor === 2 || frame2.anchor === 3;
    const center = frame2.anchor === 4;
    const x = center ? Math.round(width / 2) : right ? width - margin : margin;
    const y = top ? margin : height - margin - blockH;
    return {
      lines,
      fontPx,
      x,
      y,
      align: center ? "center" : right ? "right" : "left",
      logoBox: logoH ? { x: center ? Math.round(width / 2 - logoH) : right ? width - margin - logoH * 2 : margin, y, w: logoH * 2, h: logoH } : null
    };
  }

  // src/core/visual/visPhases.ts
  var PHASES = [
    {
      id: "build",
      label: "Aufbau",
      presetId: "starfield",
      maxEffects: 1,
      show: { minDwellS: 10, fadeS: 3, onsetThreshold: 0.9, energyJump: 0.5, quantize: "bar" }
    },
    {
      id: "trance",
      label: "Trance",
      presetId: "psy",
      maxEffects: 2,
      show: { minDwellS: 7, fadeS: 2, onsetThreshold: 0.82, energyJump: 0.4, quantize: "bar" }
    },
    {
      id: "peak",
      label: "H\xF6hepunkt",
      presetId: "inferno",
      maxEffects: 4,
      show: { minDwellS: 3, fadeS: 0.4, onsetThreshold: 0.6, energyJump: 0.25, quantize: "beat" }
    },
    {
      id: "release",
      label: "Aufl\xF6sung",
      presetId: "liquid",
      maxEffects: 1,
      show: { minDwellS: 12, fadeS: 4, onsetThreshold: 0.95, energyJump: 0.6, quantize: "bar" }
    }
  ];
  var PHASE_IDS = PHASES.map((phase) => phase.id);
  function phaseById(id) {
    return PHASES.find((phase) => phase.id === id);
  }

  // src/core/visual/autopilot.ts
  var VisualAutopilot = class {
    constructor(seed) {
      this.seed = seed;
      this.detector = new PhaseDetector();
      this.palette = null;
      this.paletteKey = "";
      this.derivedPreset = null;
      this.derivedFrom = null;
      this.layerKey = "";
      this.layerPlan = { ghost: false, mode: "normal", opacity: 0 };
      this.lastS = -1;
      this.dt = 0;
      this.lift = 0;
      this.phase = PHASES[1];
      this.sceneKey = "0";
      this.layer = createLayerFrame();
      this.clip = createClipAction();
      this.scratch = { zoom: 1, rotation: 0, warp: 0, hue: 0, flow: 0, brightness: 0, contrast: 0, displacement: 0, glow: 0, symmetry: 1 };
      this.paletteBase = null;
      this.paletteOut = null;
      this.bank = new ModulatorBank(seed);
      this.clipRepeat = new ClipRepeat(seed);
      this.textLayer = new TextLayerController(seed);
      this.frame = {
        phase: this.phase,
        phaseChanged: false,
        preset: presetById(""),
        layer: this.layer,
        clip: this.clip,
        text: this.textLayer.frame,
        palette: presetById("").palette.colors
      };
    }
    /** Trackdaten (Künstler, Titel, Tonart, Cover) – wird bei jedem neuen Track einmal gesetzt, nicht pro Frame. */
    setTrack(track, timeS) {
      const cover = track?.coverPixels ? averageRgb(track.coverPixels, 7) : null;
      this.palette = derivePalette({ seed: this.seed, key: track?.key, cover });
      this.paletteKey = `${track?.key ?? ""}|${cover ? cover.join(",") : ""}`;
      this.derivedPreset = null;
      this.paletteOut = null;
      this.textLayer.setTrack(track, timeS);
    }
    /** Der Phasenmakro-Eintrag der aktuell erkannten Phase. */
    get currentPhase() {
      return this.phase;
    }
    /** Ein Regie-Schritt je Frame. `basePreset` = Preset ohne Palette (Vorgabe oder Phasen-Preset). */
    step(f, timeS, scene, basePreset) {
      const out = this.frame;
      this.dt = this.lastS < 0 ? 0 : Math.min(0.25, Math.max(0, timeS - this.lastS));
      this.lastS = timeS;
      const detected = this.detector.step(f, timeS);
      this.phase = phaseById(detected.phaseId) ?? this.phase;
      out.phase = this.phase;
      out.phaseChanged = detected.changed;
      if (detected.changed) this.textLayer.onSection(timeS);
      this.bank.begin(f, timeS);
      this.sceneKey = `${scene.index}|${this.phase.id}`;
      const base = basePreset ?? presetById(this.phase.presetId);
      if (this.derivedFrom !== base || !this.derivedPreset) {
        this.derivedFrom = base;
        this.derivedPreset = applyPalette(base, this.palette);
        out.palette = this.derivedPreset.palette.colors.slice(0, 4);
      }
      out.preset = this.derivedPreset;
      const key = `${scene.index}|${this.phase.id}`;
      if (key !== this.layerKey) {
        this.layerKey = key;
        this.layerPlan = planLayer(this.seed, key, this.phase.id);
      }
      this.lift = this.lift + (clamp013(f.bass) - this.lift) * (1 - Math.exp(-this.dt / 0.25));
      const sinceFade = Math.max(0, scene.elapsedS - scene.fadeS);
      layerFrame(this.layerPlan, scene.fade, sinceFade, this.lift, this.layer);
      if (scene.kind === "clip") {
        this.clipRepeat.step(f, timeS, this.phase.id, key, scene.clipPosS, this.clip);
      } else {
        this.clip.mode = "play";
        this.clip.rate = 1;
        this.clip.seekTo = Number.NaN;
        this.clip.pause = false;
      }
      this.textLayer.step(timeS);
      return out;
    }
    /** Preset mit der Track-Palette (für Renderer ohne Medien-Kette); je Basis-Preset und Track einmal berechnet. */
    withPalette(base) {
      if (this.paletteBase !== base || !this.paletteOut) {
        this.paletteBase = base;
        this.paletteOut = applyPalette(base, this.palette);
      }
      return this.paletteOut;
    }
    /**
     * Modulation auf Preset-Parameter (V8.1 für das generative Feld ohne Effektkette): Hüllkurve/LFO verändern
     * Verzerrung, Glow, Displacement, Fluss und Farbton leicht um den Wert der Abbildung. Schreibt in ein
     * wiederverwendetes Objekt (Ergebnis nur bis zum nächsten Aufruf gültig).
     */
    modulateParams(p, f) {
      const out = this.scratch;
      Object.assign(out, p);
      const phase = this.phase.id;
      const key = this.sceneKey;
      const m = (name) => {
        this.bank.plan("param:" + name, phase, key);
        return this.bank.amount("param:" + name, f, this.dt);
      };
      out.warp = clamp013(p.warp * (0.6 + 0.8 * m("warp")));
      out.glow = clamp013(p.glow * (0.6 + 0.8 * m("glow")));
      out.displacement = clamp013(p.displacement * (0.6 + 0.8 * m("displacement")));
      out.flow = Math.max(0, p.flow * (0.75 + 0.5 * m("flow")));
      out.hue = ((p.hue + (m("hue") - 0.5) * 36) % 360 + 360) % 360;
      return out;
    }
    /** Stärken der gewählten Effekte nach Hüllkurve/LFO modulieren (in-place; die Picks gehören dem Aufrufer). */
    modulate(picks, f) {
      for (const pick of picks) {
        this.bank.plan(pick.id, this.phase.id, this.sceneKey);
        const m = this.bank.amount(pick.id, f, this.dt);
        pick.amount = Math.max(0.1, Math.min(1, 0.4 * pick.amount + 0.6 * m));
      }
      return picks;
    }
    /** Schlüssel der Szene+Phase (für den Effekt-Regisseur: neue Wahl bei Phasenwechsel). */
    get directorKey() {
      return this.sceneKey;
    }
    get paletteSource() {
      return this.palette?.source ?? null;
    }
    get trackKey() {
      return this.paletteKey;
    }
  };

  // src/core/visual/textLayerCanvas.ts
  var css = (c) => `rgb(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)})`;
  function drawTextLayer(ctx, width, height, frame2, logo, accent = [1, 1, 1]) {
    ctx.clearRect(0, 0, width, height);
    const box = layoutText(frame2, width, height);
    ctx.save();
    if (box.logoBox && logo && logo.width > 0 && logo.height > 0) {
      const scale = Math.min(box.logoBox.w / logo.width, box.logoBox.h / logo.height);
      const w = logo.width * scale;
      const h = logo.height * scale;
      const x = box.align === "right" ? box.logoBox.x + box.logoBox.w - w : box.align === "center" ? box.logoBox.x + (box.logoBox.w - w) / 2 : box.logoBox.x;
      ctx.drawImage(logo.img, x, box.logoBox.y, w, h);
    }
    ctx.font = `600 ${box.fontPx}px sans-serif`;
    ctx.textAlign = box.align;
    ctx.textBaseline = "top";
    ctx.lineJoin = "round";
    ctx.lineWidth = Math.max(2, box.fontPx * 0.12);
    ctx.strokeStyle = "rgba(0,0,0,0.55)";
    const startY = box.y + (box.logoBox ? box.logoBox.h + Math.round(box.fontPx * 0.4) : 0);
    box.lines.forEach((line, i) => {
      const y = startY + i * Math.round(box.fontPx * 1.25);
      ctx.strokeText(line, box.x, y);
      ctx.fillStyle = box.lines.length > 1 && i === 0 ? css([0.55 + 0.45 * accent[0], 0.55 + 0.45 * accent[1], 0.55 + 0.45 * accent[2]]) : "#ffffff";
      ctx.fillText(line, box.x, y);
    });
    ctx.restore();
  }

  // src/core/visual/i420Pack.ts
  var VERTEX = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;
  var FRAGMENT = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D u_src;
uniform ivec2 u_size;
out vec4 o;
float lumaOf(vec3 c) { return (16.0 + 65.481 * c.r + 128.553 * c.g + 24.966 * c.b) / 255.0; }
float uOf(vec3 c) { return (128.0 - 37.797 * c.r - 74.203 * c.g + 112.0 * c.b) / 255.0; }
float vOf(vec3 c) { return (128.0 + 112.0 * c.r - 93.786 * c.g - 18.214 * c.b) / 255.0; }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  int W = u_size.x;
  int H = u_size.y;
  int wp = W / 4;
  vec4 v = vec4(0.0);
  if (p.y < H) {
    for (int k = 0; k < 4; k++) {
      vec3 c = texelFetch(u_src, ivec2(4 * p.x + k, H - 1 - p.y), 0).rgb;
      v[k] = lumaOf(c);
    }
  } else {
    int qsize = (W / 2) * (H / 2);
    for (int k = 0; k < 4; k++) {
      int base = ((p.y - H) * wp + p.x) * 4 + k;
      int plane = base / qsize;
      int idx = base - plane * qsize;
      int cy = idx / (W / 2);
      int cx = idx - cy * (W / 2);
      // Mitte des 2x2-Blocks: LINEAR-Filter mittelt die vier Luma-Pixel.
      vec2 uv = vec2(float(2 * cx) + 1.0, float(H - 2 * cy) - 1.0) / vec2(float(W), float(H));
      vec3 c = texture(u_src, uv).rgb;
      v[k] = plane == 0 ? uOf(c) : vOf(c);
    }
  }
  o = clamp(v, 0.0, 1.0);
}`;
  function i420Supported(width, height) {
    return width > 0 && height > 0 && width % 4 === 0 && height % 2 === 0;
  }
  function createI420Packer(gl, width, height) {
    if (!i420Supported(width, height) || typeof gl.fenceSync !== "function") return null;
    const packW = width / 4;
    const packH = height * 3 / 2;
    const bytes = packW * packH * 4;
    const compile2 = (type, source2) => {
      const shader = gl.createShader(type);
      if (!shader) return null;
      gl.shaderSource(shader, source2);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        console.warn("[visual:i420] Shader:", String(gl.getShaderInfoLog(shader)).slice(0, 200));
        return null;
      }
      return shader;
    };
    const vs = compile2(gl.VERTEX_SHADER, VERTEX);
    const fs = compile2(gl.FRAGMENT_SHADER, FRAGMENT);
    const program = gl.createProgram();
    if (!vs || !fs || !program) return null;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
    const uSrc = gl.getUniformLocation(program, "u_src");
    const uSize = gl.getUniformLocation(program, "u_size");
    const vao = gl.createVertexArray();
    const source = gl.createTexture();
    const target = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!vao || !source || !target || !fbo) return null;
    const savedTex = gl.getParameter(gl.TEXTURE_BINDING_2D);
    gl.bindTexture(gl.TEXTURE_2D, source);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, width, height, 0, gl.RGB, gl.UNSIGNED_BYTE, null);
    gl.bindTexture(gl.TEXTURE_2D, target);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, packW, packH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindTexture(gl.TEXTURE_2D, savedTex);
    const savedFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, savedFbo);
    if (!complete) return null;
    const pbos = [gl.createBuffer(), gl.createBuffer()];
    for (const pbo of pbos) {
      if (!pbo) return null;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, bytes, gl.STREAM_READ);
    }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    const fences = [null, null];
    let lastGetMs = 0;
    const views = [new Uint8Array(bytes), new Uint8Array(bytes)];
    const pass = () => {
      const prog = gl.getParameter(gl.CURRENT_PROGRAM);
      const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
      const prevVao = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
      const prevUnit = gl.getParameter(gl.ACTIVE_TEXTURE);
      const prevViewport = gl.getParameter(gl.VIEWPORT);
      const blend = gl.isEnabled(gl.BLEND);
      const depth = gl.isEnabled(gl.DEPTH_TEST);
      const scissor = gl.isEnabled(gl.SCISSOR_TEST);
      if (blend) gl.disable(gl.BLEND);
      if (depth) gl.disable(gl.DEPTH_TEST);
      if (scissor) gl.disable(gl.SCISSOR_TEST);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.activeTexture(gl.TEXTURE7);
      gl.bindTexture(gl.TEXTURE_2D, source);
      gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, width, height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, packW, packH);
      gl.useProgram(program);
      gl.uniform1i(uSrc, 7);
      gl.uniform2i(uSize, width, height);
      gl.bindVertexArray(vao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(prevVao);
      gl.useProgram(prog);
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
      gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
      gl.activeTexture(prevUnit);
      if (blend) gl.enable(gl.BLEND);
      if (depth) gl.enable(gl.DEPTH_TEST);
      if (scissor) gl.enable(gl.SCISSOR_TEST);
    };
    const issue = (slot) => {
      pass();
      const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbos[slot]);
      gl.readPixels(0, 0, packW, packH, gl.RGBA, gl.UNSIGNED_BYTE, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
      const old = fences[slot];
      if (old) gl.deleteSync(old);
      fences[slot] = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
    };
    const fetch = async (slot) => {
      const fence = fences[slot];
      if (!fence) throw new Error("i420: nothing issued");
      for (; ; ) {
        const status = gl.clientWaitSync(fence, 0, 0);
        if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) break;
        if (status === gl.WAIT_FAILED) throw new Error("i420: fence wait failed");
        await new Promise((resolve2) => setTimeout(resolve2, 0));
      }
      gl.deleteSync(fence);
      fences[slot] = null;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbos[slot]);
      const t = performance.now();
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, views[slot]);
      lastGetMs = performance.now() - t;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      return views[slot];
    };
    const readSync = () => {
      pass();
      const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      const out = new Uint8Array(bytes);
      gl.readPixels(0, 0, packW, packH, gl.RGBA, gl.UNSIGNED_BYTE, out);
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
      return out;
    };
    const dispose2 = () => {
      for (const f of fences) if (f) gl.deleteSync(f);
      for (const pbo of pbos) if (pbo) gl.deleteBuffer(pbo);
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(source);
      gl.deleteTexture(target);
      gl.deleteVertexArray(vao);
      gl.deleteProgram(program);
    };
    return { bytes, get lastGetMs() {
      return lastGetMs;
    }, issue, fetch, readSync, dispose: dispose2 };
  }

  // src/core/visual/overlayPass.ts
  var VERTEX2 = `attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;
  var FRAGMENT2 = `precision mediump float;
varying vec2 v_uv;
uniform sampler2D u_tex;
uniform float u_opacity;
void main() {
  vec4 t = texture2D(u_tex, v_uv);
  gl_FragColor = vec4(t.rgb, t.a * u_opacity);
}`;
  function createOverlayPass(gl) {
    const compile2 = (type, source) => {
      const s = gl.createShader(type);
      if (!s) return null;
      gl.shaderSource(s, source);
      gl.compileShader(s);
      return gl.getShaderParameter(s, gl.COMPILE_STATUS) ? s : null;
    };
    const vs = compile2(gl.VERTEX_SHADER, VERTEX2);
    const fs = compile2(gl.FRAGMENT_SHADER, FRAGMENT2);
    const program = gl.createProgram();
    const tex = gl.createTexture();
    if (!vs || !fs || !program || !tex) return null;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.bindAttribLocation(program, 0, "a_pos");
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
    const uTex = gl.getUniformLocation(program, "u_tex");
    const uOpacity = gl.getUniformLocation(program, "u_opacity");
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    let ready = false;
    return {
      set(source) {
        ready = false;
        if (!source) return;
        try {
          gl.activeTexture(gl.TEXTURE2);
          gl.bindTexture(gl.TEXTURE_2D, tex);
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
          gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
          ready = true;
        } catch {
          ready = false;
        }
      },
      draw(opacity, width, height, restore) {
        if (!(opacity > 2e-3) || !ready) return;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, width, height);
        gl.useProgram(program);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.uniform1i(uTex, 2);
        gl.uniform1f(uOpacity, Math.min(1, opacity));
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.disable(gl.BLEND);
        gl.useProgram(restore);
      },
      dispose() {
        try {
          gl.deleteTexture(tex);
          gl.deleteProgram(program);
          gl.deleteShader(vs);
          gl.deleteShader(fs);
        } catch {
        }
      }
    };
  }

  // src/core/visual/effects/shaders.ts
  var VERTEX3 = `attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;
  var COPY_FRAGMENT = `precision mediump float;
varying vec2 v_uv;
uniform sampler2D u_src;
void main() { gl_FragColor = vec4(texture2D(u_src, v_uv).rgb, 1.0); }`;
  var HEADER = `precision highp float;
varying vec2 v_uv;
uniform sampler2D u_src;
uniform sampler2D u_h1;
uniform sampler2D u_h2;
uniform sampler2D u_glyph;
uniform vec2 u_res;
uniform float u_time;
uniform float u_amount;
uniform vec4 u_audio;
uniform float u_energy;
uniform float u_seed;
uniform vec3 u_pal[4];

float hash11(float n) { return fract(sin(n * 127.1) * 43758.5453); }
float hash21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
vec2 hash22(vec2 p) {
  p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
  return fract(sin(p) * 43758.5453123);
}
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
             mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) {
  float a = 0.5;
  float s = 0.0;
  for (int i = 0; i < 4; i++) {
    s += a * vnoise(p);
    p = p * 2.03 + 17.0;
    a *= 0.5;
  }
  return s;
}
float lum(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
vec3 S(vec2 uv) { return texture2D(u_src, clamp(uv, 0.0, 1.0)).rgb; }
vec3 hueRot(vec3 color, float angle) {
  float s = sin(angle);
  float c = cos(angle);
  mat3 m = mat3(
    0.299 + 0.701 * c + 0.168 * s, 0.587 - 0.587 * c + 0.330 * s, 0.114 - 0.114 * c - 0.497 * s,
    0.299 - 0.299 * c - 0.328 * s, 0.587 + 0.413 * c + 0.035 * s, 0.114 - 0.114 * c + 0.292 * s,
    0.299 - 0.300 * c + 1.250 * s, 0.587 - 0.588 * c - 1.050 * s, 0.114 + 0.886 * c - 0.203 * s
  );
  return clamp(color * m, 0.0, 1.0);
}
`;
  var FOOTER = `
void main() {
  vec3 src = S(v_uv);
  vec3 fx = effect(v_uv, src);
  gl_FragColor = vec4(mix(src, clamp(fx, 0.0, 1.0), clamp(u_amount * 1.25, 0.0, 1.0)), 1.0);
}`;
  function fragmentFor(id) {
    const body = EFFECT_SOURCES[id];
    if (!body) throw new Error("unknown effect: " + id);
    return HEADER + body + FOOTER;
  }
  var EFFECT_SOURCES = {
    // 1 Edge Detection – Sobel auf der Helligkeit, Kanten im Preset-Neon
    edge: `
vec3 effect(vec2 uv, vec3 src) {
  vec2 px = (1.2 + 2.0 * u_audio.z) / u_res;
  float tl = lum(S(uv + vec2(-px.x, px.y)));
  float t = lum(S(uv + vec2(0.0, px.y)));
  float tr = lum(S(uv + px));
  float l = lum(S(uv + vec2(-px.x, 0.0)));
  float r = lum(S(uv + vec2(px.x, 0.0)));
  float bl = lum(S(uv - px));
  float b = lum(S(uv + vec2(0.0, -px.y)));
  float br = lum(S(uv + vec2(px.x, -px.y)));
  float gx = -tl - 2.0 * l - bl + tr + 2.0 * r + br;
  float gy = -tl - 2.0 * t - tr + bl + 2.0 * b + br;
  float e = clamp(length(vec2(gx, gy)) * 1.6, 0.0, 1.0);
  vec3 neon = mix(u_pal[1], u_pal[2], 0.5 + 0.5 * sin(u_time * 0.8 + uv.x * 3.0));
  return vec3(0.02, 0.02, 0.04) + src * 0.12 + e * (neon * 1.4 + 0.2);
}`,
    // 2 Hexagon Pixelation
    hexpixel: `
vec3 effect(vec2 uv, vec3 src) {
  float a = u_res.x / u_res.y;
  float n = mix(90.0, 22.0, u_amount) * (1.0 - 0.15 * u_audio.x);
  vec2 p = vec2(uv.x * a, uv.y) * n;
  vec2 r = vec2(1.0, 1.7320508);
  vec2 h = r * 0.5;
  vec2 A = mod(p, r) - h;
  vec2 B = mod(p - h, r) - h;
  vec2 gv = dot(A, A) < dot(B, B) ? A : B;
  vec2 c = (p - gv) / n;
  c.x /= a;
  float edge = smoothstep(0.55, 0.38, length(gv));
  return S(c) * mix(0.6, 1.05, edge);
}`,
    // 3 Voronoi Glitch – Zellen verschieben sich gegeneinander
    voronoi: `
vec3 effect(vec2 uv, vec3 src) {
  float a = u_res.x / u_res.y;
  vec2 p = vec2(uv.x * a, uv.y) * (6.0 + 6.0 * u_audio.x);
  vec2 ip = floor(p);
  vec2 fp = fract(p);
  float d1 = 8.0;
  float d2 = 8.0;
  vec2 cid = vec2(0.0);
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 g = vec2(float(x), float(y));
      vec2 o = hash22(ip + g);
      o = 0.5 + 0.5 * sin(u_time * 0.7 + 6.2831853 * o);
      vec2 d = g + o - fp;
      float dd = dot(d, d);
      if (dd < d1) { d2 = d1; d1 = dd; cid = ip + g; }
      else if (dd < d2) { d2 = dd; }
    }
  }
  vec2 sh = (hash22(cid) - 0.5) * 0.14 * (0.3 + u_audio.w + 0.5 * u_audio.x) * u_amount;
  float edge = smoothstep(0.0, 0.07, sqrt(d2) - sqrt(d1));
  return S(uv + sh) * mix(0.35, 1.0, edge);
}`,
    // 4 ASCII (geometrisch) – Punkt, Plus, Rahmen, Block nach Helligkeit
    ascii: `
vec3 effect(vec2 uv, vec3 src) {
  float a = u_res.x / u_res.y;
  float cell = mix(70.0, 36.0, u_amount);
  vec2 p = vec2(uv.x * a, uv.y) * cell;
  vec2 ip = floor(p);
  vec2 f = fract(p) - 0.5;
  vec2 cuv = (ip + 0.5) / cell;
  cuv.x /= a;
  vec3 col = S(cuv);
  float l = lum(col);
  float shape = 0.0;
  float d = max(abs(f.x), abs(f.y));
  if (l >= 0.2 && l < 0.4) {
    shape = smoothstep(0.10, 0.06, length(f));
  } else if (l >= 0.4 && l < 0.6) {
    shape = max(smoothstep(0.08, 0.04, abs(f.x)) * step(abs(f.y), 0.3),
                smoothstep(0.08, 0.04, abs(f.y)) * step(abs(f.x), 0.3));
  } else if (l >= 0.6 && l < 0.8) {
    shape = smoothstep(0.38, 0.34, d) * smoothstep(0.16, 0.20, d);
  } else if (l >= 0.8) {
    shape = step(d, 0.4);
  }
  return col * shape * 1.15;
}`,
    // 5 Triangulate – Low-Poly-Dreiecksraster, Ecken zucken mit dem Bass
    triangulate: `
vec3 effect(vec2 uv, vec3 src) {
  float a = u_res.x / u_res.y;
  float n = mix(60.0, 14.0, u_amount);
  vec2 p = vec2(uv.x * a, uv.y) * n;
  vec2 g = vec2(p.x - p.y * 0.57735027, p.y * 1.15470054);
  vec2 i = floor(g);
  vec2 f = fract(g);
  float up = step(1.0, f.x + f.y);
  vec2 c = i + mix(vec2(1.0 / 3.0), vec2(2.0 / 3.0), up);
  vec2 pc = vec2(c.x + c.y * 0.5, c.y * 0.8660254);
  pc += (hash22(i + up * 17.0) - 0.5) * u_audio.x * 0.5;
  vec2 q = pc / n;
  q.x /= a;
  return S(q) * (0.85 + 0.3 * hash21(i + up * 3.1));
}`,
    // 6 Feedback-Schleife – Tunnel durch Rückkopplung mit Zoom und Drehung
    feedback: `
vec3 effect(vec2 uv, vec3 src) {
  float z = 0.975 - 0.03 * u_audio.x * u_amount;
  float dir = mod(floor(u_time * 0.5), 2.0) * 2.0 - 1.0;
  float ang = 0.015 * (1.0 + u_audio.z * 2.0) * dir * u_amount;
  vec2 p = uv - 0.5;
  float c = cos(ang);
  float s = sin(ang);
  p = mat2(c, -s, s, c) * p;
  p = p * z + 0.5;
  vec3 prev = hueRot(texture2D(u_h1, clamp(p, 0.0, 1.0)).rgb, 0.04 * u_amount);
  return max(src, prev * (0.88 + 0.08 * u_amount));
}`,
    // 7 Echo Trace / Trails – Geisterbilder aus den letzten Frames
    echo: `
vec3 effect(vec2 uv, vec3 src) {
  vec3 p1 = texture2D(u_h1, uv).rgb;
  vec3 p2 = texture2D(u_h2, uv).rgb;
  vec3 trail = max(p1 * (0.78 + 0.14 * u_amount), p2 * (0.6 + 0.2 * u_amount));
  return max(src, trail);
}`,
    // 8 Pixel Sorting – Fenster von 12 Pixeln nach Helligkeit sortiert
    pixelsort: `
vec3 effect(vec2 uv, vec3 src) {
  float stp = max(1.0, u_res.x / 640.0);
  float px = uv.x * u_res.x;
  float wstart = floor(px / (12.0 * stp)) * 12.0 * stp;
  float t = floor((px - wstart) / stp);
  vec3 cols[12];
  float l[12];
  float mean = 0.0;
  for (int i = 0; i < 12; i++) {
    vec2 q = vec2((wstart + (float(i) + 0.5) * stp) / u_res.x, uv.y);
    cols[i] = S(q);
    l[i] = lum(cols[i]);
    mean += l[i] / 12.0;
  }
  vec3 outc = src;
  for (int i = 0; i < 12; i++) {
    float rank = 0.0;
    for (int j = 0; j < 12; j++) {
      if (l[j] < l[i] || (l[j] == l[i] && j < i)) { rank += 1.0; }
    }
    if (abs(rank - t) < 0.5) { outc = cols[i]; }
  }
  float gate = smoothstep(0.12, 0.3, mean + 0.25 * u_audio.y);
  return mix(src, outc, gate);
}`,
    // 9 Linear Cloner – Wiederholungen mit Spiegelung und Farbversatz
    cloner: `
vec3 effect(vec2 uv, vec3 src) {
  float n = 1.0 + floor(u_amount * 4.0 + u_audio.x * 2.0);
  float idx = floor(uv.x * n);
  vec2 p = vec2(fract(uv.x * n), uv.y);
  p.x = mix(p.x, 1.0 - p.x, mod(idx, 2.0));
  p.y += (hash11(idx) - 0.5) * 0.05 * u_amount * sin(u_time + idx);
  return hueRot(S(p), idx * 0.35 * u_amount);
}`,
    // 10 Corner Color Tint – Ecken in den Preset-Farben
    cornertint: `
vec3 effect(vec2 uv, vec3 src) {
  vec3 bottom = mix(u_pal[0], u_pal[1], uv.x);
  vec3 top = mix(u_pal[2], u_pal[3], uv.x);
  vec3 tint = mix(bottom, top, uv.y);
  float w = smoothstep(0.15, 0.95, length(uv - 0.5) * 1.4);
  return mix(src, src * tint * 1.6 + tint * 0.08, w);
}`,
    // 11 Bright/Contrast als Effekt – hartes Schwarz/Weiß
    contrast: `
vec3 effect(vec2 uv, vec3 src) {
  float k = 1.0 + 9.0 * u_amount * (0.6 + 0.4 * u_energy);
  vec3 c = (src - 0.5) * k + 0.5;
  vec3 bw = vec3(smoothstep(0.42 - 0.1 * u_audio.x, 0.58, lum(src)));
  return mix(c, bw, 0.5 * u_amount);
}`,
    // 12 Dithering – Bayer 8x8, wenige Farbstufen
    dither: `
float b2(vec2 p) { vec2 q = mod(floor(p), 2.0); return 2.0 * abs(q.x - q.y) + q.y; }
float b8(vec2 p) {
  vec2 f = floor(p);
  return (16.0 * b2(mod(f, 2.0)) + 4.0 * b2(mod(floor(f / 2.0), 2.0)) + b2(mod(floor(f / 4.0), 2.0))) / 64.0;
}
vec3 effect(vec2 uv, vec3 src) {
  float px = max(1.0, floor(u_res.x / 480.0));
  vec2 p = floor(uv * u_res / px);
  vec3 s = S((p + 0.5) * px / u_res);
  float lv = mix(8.0, 2.0, u_amount) - 1.0;
  return floor(s * lv + 0.5 + (b8(p) - 0.5)) / lv;
}`,
    // 13 Geometric ASCII – gedrehte Balken, Rauten bei Helligkeit
    geoascii: `
vec3 effect(vec2 uv, vec3 src) {
  float a = u_res.x / u_res.y;
  float cell = mix(60.0, 30.0, u_amount);
  vec2 p = vec2(uv.x * a, uv.y) * cell;
  vec2 ip = floor(p);
  vec2 f = fract(p) - 0.5;
  vec2 cuv = (ip + 0.5) / cell;
  cuv.x /= a;
  vec3 col = S(cuv);
  float l = lum(col);
  float ang = l * 3.14159 + u_time * 0.2;
  vec2 q = mat2(cos(ang), -sin(ang), sin(ang), cos(ang)) * f;
  float bar = smoothstep(0.16 * (0.3 + l), 0.05, abs(q.y)) * step(abs(q.x), 0.42);
  float diamond = step(abs(f.x) + abs(f.y), 0.45);
  float shape = l > 0.75 ? diamond : bar;
  return col * shape * 1.2 * step(0.08, l);
}`,
    // 14 Text-ASCII – Zeichenatlas " .:-=+*#%@"
    glyph: `
vec3 effect(vec2 uv, vec3 src) {
  float cw = mix(18.0, 10.0, u_amount);
  vec2 grid = vec2(u_res.x / cw, u_res.y / (cw * 2.0));
  vec2 p = uv * grid;
  vec2 ip = floor(p);
  vec2 f = fract(p);
  vec3 col = S((ip + 0.5) / grid);
  float l = clamp(lum(col) * (1.0 + 0.3 * u_audio.y), 0.0, 0.999);
  float idx = floor(l * 10.0);
  float g = texture2D(u_glyph, vec2((idx + f.x) / 10.0, f.y)).r;
  return col * g * 1.6 + src * 0.05;
}`,
    // 15 Glitch – Blockverschiebung, Kanalversatz, Zeilenraster
    glitch: `
vec3 effect(vec2 uv, vec3 src) {
  float t = floor(u_time * 14.0);
  float band = floor(uv.y * mix(10.0, 40.0, hash11(t)));
  float on = step(1.0 - (0.15 + 0.5 * u_audio.w + 0.2 * u_energy), hash21(vec2(band, t)));
  float shift = (hash21(vec2(band + 7.0, t)) - 0.5) * 0.25 * on;
  vec2 q = vec2(uv.x + shift, uv.y);
  float sp = 0.01 * on * (1.0 + u_audio.w * 2.0);
  vec3 c = vec3(S(q + vec2(sp, 0.0)).r, S(q).g, S(q - vec2(sp, 0.0)).b);
  float burst = step(0.92, hash11(t + 3.0)) * u_audio.w;
  c = mix(c, c.bgr, burst);
  c *= 1.0 - 0.06 * step(0.5, fract(uv.y * u_res.y * 0.5)) * on;
  return c;
}`,
    // 16 Bloom – heller Überstrahl aus 24 Spiralproben
    bloom: `
vec3 effect(vec2 uv, vec3 src) {
  float a = u_res.x / u_res.y;
  vec3 acc = vec3(0.0);
  float r = (0.006 + 0.02 * u_amount + 0.01 * u_audio.x) * 3.0;
  for (int i = 0; i < 24; i++) {
    float fi = float(i);
    float ang = fi * 2.3999632;
    float rad = sqrt((fi + 0.5) / 24.0);
    vec2 o = vec2(cos(ang) / a, sin(ang)) * rad * r;
    acc += max(S(uv + o) - 0.5, 0.0) * (1.0 - 0.5 * rad);
  }
  return src + acc / 24.0 * 7.0 * (0.8 + u_audio.x);
}`,
    // 17 Procedural Noise – Körnung und organische Helligkeitswolken
    noise: `
vec3 effect(vec2 uv, vec3 src) {
  float a = u_res.x / u_res.y;
  float g = hash21(floor(uv * u_res) + floor(u_time * 24.0)) - 0.5;
  float f = fbm(vec2(uv.x * a, uv.y) * 4.0 + u_time * 0.15) - 0.5;
  vec3 tint = mix(u_pal[0], u_pal[2], f + 0.5);
  return src * (1.0 + f * 0.6) + g * 0.45 + tint * f * 0.25;
}`,
    // 18 Kaleidoscope – 3 bis 8 Segmente
    kaleido: `
vec3 effect(vec2 uv, vec3 src) {
  float a = u_res.x / u_res.y;
  vec2 p = vec2((uv.x - 0.5) * a, uv.y - 0.5);
  p += 0.06 * vec2(sin(u_time * 0.3), cos(u_time * 0.23));
  float n = 3.0 + floor(u_amount * 5.0 + 0.5);
  float sec = 6.2831853 / n;
  float ang = atan(p.y, p.x) + u_time * 0.1 + u_audio.z * 0.5;
  float rad = length(p) * (0.8 + 0.5 * u_audio.x);
  ang = abs(mod(ang + sec * 0.5, sec) - sec * 0.5);
  vec2 q = vec2(cos(ang), sin(ang)) * rad;
  return S(vec2(q.x / a + 0.5, q.y + 0.5));
}`,
    // 19 Mirror Quad – Spiegelung an beiden Achsen
    mirrorquad: `
vec3 effect(vec2 uv, vec3 src) {
  vec2 p = uv + 0.03 * vec2(sin(u_time * 0.4), cos(u_time * 0.3)) * u_amount;
  p = 0.5 - abs(p - 0.5);
  float k = mix(1.0, 2.0, 0.5 + 0.5 * sin(u_time * 0.2));
  return S(p * k);
}`,
    // 20 Dot Screen / Halftone – gedrehtes Punktraster
    halftone: `
vec3 effect(vec2 uv, vec3 src) {
  float a = u_res.x / u_res.y;
  float cells = mix(110.0, 45.0, u_amount);
  float ang = 0.261799 + u_time * 0.02;
  float c = cos(ang);
  float s = sin(ang);
  vec2 p = mat2(c, -s, s, c) * (vec2(uv.x * a, uv.y) * cells);
  vec2 ip = floor(p);
  vec2 f = fract(p) - 0.5;
  vec2 back = (mat2(c, s, -s, c) * (ip + 0.5)) / cells;
  vec3 col = S(vec2(back.x / a, back.y));
  float rad = 0.5 * sqrt(lum(col)) * (0.7 + 0.5 * u_audio.x);
  return col * smoothstep(rad, rad - 0.12, length(f)) * 1.1;
}`,
    // 21 Hue Rotate – Farbton dreht kontinuierlich im Takt
    huerotate: `
vec3 effect(vec2 uv, vec3 src) {
  return hueRot(src, u_time * 0.8 + u_audio.y * 3.0);
}`,
    // 22 Delay RGB – Kanäle aus früheren Frames plus Versatz
    delayrgb: `
vec3 effect(vec2 uv, vec3 src) {
  vec2 o = vec2(0.006, 0.0) * (1.0 + 3.0 * u_audio.x) * u_amount;
  float r = S(uv - o).r;
  float g = texture2D(u_h1, clamp(uv, 0.0, 1.0)).g;
  float b = texture2D(u_h2, clamp(uv + o, 0.0, 1.0)).b;
  return vec3(r, mix(src.g, g, 0.8), mix(src.b, b, 0.8));
}`,
    // 23 Twitch – kurzes, zufälliges Verreißen
    twitch: `
vec3 effect(vec2 uv, vec3 src) {
  float rate = 8.0 + 10.0 * u_audio.w;
  float slot = floor(u_time * rate);
  float h = hash11(slot + u_seed * 13.0);
  float on = step(1.0 - (0.12 + 0.35 * u_audio.w + 0.1 * u_energy), h);
  vec2 d = (hash22(vec2(slot, 7.0)) - 0.5) * 0.22 * on;
  vec2 p = (uv - 0.5) * (1.0 + 0.18 * on * hash11(slot + 1.0)) + 0.5 + d;
  return S(p);
}`,
    // 24 Distortion – Rausch-Verzerrung (fließend)
    distort: `
vec3 effect(vec2 uv, vec3 src) {
  float a = u_res.x / u_res.y;
  vec2 q = vec2(uv.x * a, uv.y) * 3.0 + u_time * 0.2;
  vec2 n = vec2(fbm(q), fbm(q + 5.2)) - 0.5;
  return S(uv + n * 0.1 * u_amount * (1.0 + u_audio.x + u_audio.y));
}`,
    // 25 RGB Split – Kanäle gegeneinander verschoben
    rgbsplit: `
vec3 effect(vec2 uv, vec3 src) {
  vec2 dir = mix(vec2(1.0, 0.0), normalize(uv - 0.5 + 1e-4), 0.5 + 0.5 * sin(u_time * 0.3));
  float k = (0.004 + 0.018 * u_audio.w + 0.01 * u_audio.x) * u_amount;
  return vec3(S(uv + dir * k).r, S(uv).g, S(uv - dir * k).b);
}`
  };

  // src/core/visual/effects/chain.ts
  var GLYPHS = " .:-=+*#%@";
  var UNIFORMS = [
    "u_src",
    "u_h1",
    "u_h2",
    "u_glyph",
    "u_res",
    "u_time",
    "u_amount",
    "u_audio",
    "u_energy",
    "u_seed",
    "u_pal[0]",
    "u_pal[1]",
    "u_pal[2]",
    "u_pal[3]"
  ];
  function createEffectChain(gl, width, height) {
    const programs = /* @__PURE__ */ new Map();
    let w = Math.max(1, Math.round(width));
    let h = Math.max(1, Math.round(height));
    const compile2 = (type, source, label) => {
      const shader = gl.createShader(type);
      if (!shader) return null;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        console.warn("[visual:effect]", label, String(gl.getShaderInfoLog(shader)).slice(0, 300));
        gl.deleteShader(shader);
        return null;
      }
      return shader;
    };
    const vertex = compile2(gl.VERTEX_SHADER, VERTEX3, "vertex");
    if (!vertex) return null;
    const link = (fragmentSource, label) => {
      const fragment = compile2(gl.FRAGMENT_SHADER, fragmentSource, label);
      const program = gl.createProgram();
      if (!fragment || !program) return null;
      gl.attachShader(program, vertex);
      gl.attachShader(program, fragment);
      gl.bindAttribLocation(program, 0, "a_pos");
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        console.warn("[visual:effect] link", label, String(gl.getProgramInfoLog(program)).slice(0, 300));
        return null;
      }
      const loc = {};
      for (const name of UNIFORMS) loc[name] = gl.getUniformLocation(program, name);
      return { program, loc };
    };
    const programFor = (id) => {
      if (!programs.has(id)) programs.set(id, link(fragmentFor(id), id));
      return programs.get(id) ?? null;
    };
    const copyProgram = link(COPY_FRAGMENT, "copy");
    if (!copyProgram) return null;
    const makeTarget = () => {
      const tex = gl.createTexture();
      const fbo = gl.createFramebuffer();
      if (!tex || !fbo) return null;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return null;
      return { tex, fbo };
    };
    let base = null;
    let ping = null;
    let pong = null;
    let history = [];
    let histIndex = 0;
    const allocate = () => {
      base = makeTarget();
      ping = makeTarget();
      pong = makeTarget();
      history = [makeTarget(), makeTarget(), makeTarget()];
    };
    const release = () => {
      for (const t of [base, ping, pong, ...history]) {
        if (t) {
          gl.deleteTexture(t.tex);
          gl.deleteFramebuffer(t.fbo);
        }
      }
    };
    allocate();
    if (!base || !ping || !pong || history.some((t) => !t)) return null;
    const glyphTex = gl.createTexture();
    const atlas = document.createElement("canvas");
    atlas.width = GLYPHS.length * 32;
    atlas.height = 32;
    const c2d = atlas.getContext("2d");
    if (c2d && glyphTex) {
      c2d.fillStyle = "#000";
      c2d.fillRect(0, 0, atlas.width, atlas.height);
      c2d.fillStyle = "#fff";
      c2d.font = "bold 28px monospace";
      c2d.textAlign = "center";
      c2d.textBaseline = "middle";
      for (let i = 0; i < GLYPHS.length; i++) c2d.fillText(GLYPHS[i], i * 32 + 16, 17);
      gl.bindTexture(gl.TEXTURE_2D, glyphTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    }
    const bindTexture = (unit, tex) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
    };
    const draw = (target) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
      gl.viewport(0, 0, w, h);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
    const copy = (from, to) => {
      gl.useProgram(copyProgram.program);
      bindTexture(0, from.tex);
      gl.uniform1i(copyProgram.loc.u_src, 0);
      draw(to);
    };
    return {
      beginBase() {
        gl.bindFramebuffer(gl.FRAMEBUFFER, base.fbo);
        gl.viewport(0, 0, w, h);
      },
      run(picks, frame2) {
        const f = frame2.features;
        let current = base;
        let toggle = 0;
        const recent = history[(histIndex + 2) % 3];
        const older = history[(histIndex + 1) % 3];
        for (const pick of orderPicks(picks)) {
          const program = programFor(pick.id);
          if (!program) continue;
          const target = toggle === 0 ? ping : pong;
          gl.useProgram(program.program);
          bindTexture(0, current.tex);
          bindTexture(1, recent.tex);
          bindTexture(2, older.tex);
          bindTexture(3, glyphTex);
          gl.uniform1i(program.loc.u_src, 0);
          gl.uniform1i(program.loc.u_h1, 1);
          gl.uniform1i(program.loc.u_h2, 2);
          gl.uniform1i(program.loc.u_glyph, 3);
          gl.uniform2f(program.loc.u_res, w, h);
          gl.uniform1f(program.loc.u_time, frame2.timeS);
          gl.uniform1f(program.loc.u_amount, pick.amount);
          gl.uniform4f(program.loc.u_audio, f.bass, f.mid, f.treble, f.onset);
          gl.uniform1f(program.loc.u_energy, f.energy);
          gl.uniform1f(program.loc.u_seed, frame2.seed);
          for (let i = 0; i < 4; i++) {
            const c = frame2.palette[i % Math.max(1, frame2.palette.length)] ?? [0.5, 0.5, 0.5];
            gl.uniform3f(program.loc[`u_pal[${i}]`], c[0], c[1], c[2]);
          }
          draw(target);
          current = target;
          toggle ^= 1;
        }
        copy(current, history[histIndex]);
        histIndex = (histIndex + 1) % 3;
        copy(current, null);
      },
      resize(width2, height2) {
        const nw = Math.max(1, Math.round(width2));
        const nh = Math.max(1, Math.round(height2));
        if (nw === w && nh === h) return;
        release();
        w = nw;
        h = nh;
        allocate();
      },
      compiled() {
        return EFFECTS.filter((e) => programFor(e.id) !== null && effectById(e.id)).map((e) => e.id);
      },
      dispose() {
        try {
          release();
          if (glyphTex) gl.deleteTexture(glyphTex);
          for (const p of programs.values()) if (p) gl.deleteProgram(p.program);
          gl.deleteProgram(copyProgram.program);
          gl.deleteShader(vertex);
        } catch {
        }
      }
    };
  }

  // src/core/visual/webglRenderer.ts
  var MAX_SHADER_COLORS = 6;
  var VERTEX_SHADER_SOURCE = `attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = (a_pos + 1.0) * 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;
  function buildFragmentShader() {
    const colorDecls = Array.from({ length: MAX_SHADER_COLORS }, (_, i) => `uniform vec3 u_color${i};`).join("\n");
    const colorArray = Array.from({ length: MAX_SHADER_COLORS }, (_, i) => `  colors[${i}] = u_color${i};`).join("\n");
    return `precision mediump float;
varying vec2 v_uv;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_zoom;
uniform float u_rotation;
uniform float u_warp;
uniform float u_hue;
uniform float u_flow;
uniform float u_brightness;
uniform float u_contrast;
uniform float u_displacement;
uniform float u_glow;
uniform float u_symmetry;
uniform float u_colorCount;
${colorDecls}
uniform sampler2D u_sceneA;
uniform sampler2D u_sceneB;
uniform float u_sceneMix;
uniform float u_sceneTop;
uniform float u_sceneBlend;
uniform float u_sceneAmount;
uniform vec2 u_sceneSpanA;
uniform vec2 u_sceneSpanB;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

vec3 hueRotate(vec3 color, float angle) {
  float s = sin(angle);
  float c = cos(angle);
  mat3 m = mat3(
    0.299 + 0.701 * c + 0.168 * s, 0.587 - 0.587 * c + 0.330 * s, 0.114 - 0.114 * c - 0.497 * s,
    0.299 - 0.299 * c - 0.328 * s, 0.587 + 0.413 * c + 0.035 * s, 0.114 - 0.114 * c + 0.292 * s,
    0.299 - 0.300 * c + 1.250 * s, 0.587 - 0.588 * c - 1.050 * s, 0.114 + 0.886 * c - 0.203 * s
  );
  return clamp(color * m, 0.0, 1.0);
}

// V8.2 Mischmodi (Basis b, obere Ebene a); gleiche Formeln wie blendChannel in layerBlend.ts und mediaFx.
vec3 blendMode(vec3 b, vec3 a, float mode) {
  if (mode < 0.5) return a;
  if (mode < 1.5) return min(b + a, 1.0);
  if (mode < 2.5) return 1.0 - (1.0 - b) * (1.0 - a);
  if (mode < 3.5) return b * a;
  if (mode < 4.5) return abs(b - a);
  return mix(2.0 * b * a, 1.0 - 2.0 * (1.0 - b) * (1.0 - a), step(0.5, b));
}

void main() {
  vec2 uv = v_uv - 0.5;
  uv.x *= u_resolution.x / max(u_resolution.y, 1.0);

  // Zoom + Rotation (Winkel in Radiant)
  uv *= max(u_zoom, 0.05);
  float cs = cos(u_rotation);
  float sn = sin(u_rotation);
  uv = mat2(cs, -sn, sn, cs) * uv;

  // Radialspiegelung: ganzzahlige Sektoren
  float symmetry = max(u_symmetry, 1.0);
  float ang = atan(uv.y, uv.x);
  float rad = length(uv);
  float sector = 6.28318530718 / symmetry;
  ang = abs(mod(ang + sector * 0.5, sector) - sector * 0.5);
  uv = vec2(cos(ang), sin(ang)) * rad;

  // Fraktales Feld (3 Oktaven) + Fluss/Zeit
  float flow = u_time * u_flow;
  float field = 0.0;
  float amp = 0.6;
  float freq = 1.0;
  for (int i = 0; i < 3; i++) {
    field += amp * noise(uv * freq + vec2(flow, -flow * 0.7));
    amp *= 0.5;
    freq *= 2.1;
  }
  field = mix(field, field + sin((rad - flow) * 6.0) * 0.5, clamp(u_warp, 0.0, 1.0));
  field += u_displacement * (hash(uv * 3.0 + flow) - 0.5);

  // Palette entlang des Feldes mischen
  vec3 colors[${MAX_SHADER_COLORS}];
${colorArray}
  float t = clamp(field, 0.0, 0.9999) * max(u_colorCount - 1.0, 1.0);
  int idx = int(floor(t));
  float blend = fract(t);
  vec3 base = colors[0];
  for (int i = 0; i < ${MAX_SHADER_COLORS} - 1; i++) {
    if (i == idx) base = mix(colors[i], colors[i + 1], blend);
  }

  vec3 color = hueRotate(base, u_hue);
  color += pow(clamp(rad * 1.6, 0.0, 1.0), 2.0) * u_glow * base;
  color = (color - 0.5) * max(u_contrast, 0.0) + 0.5;
  color *= max(u_brightness, 0.0);

  // Vignette + leichte S\xE4ttigung
  float vignette = smoothstep(1.15, 0.25, length(v_uv - 0.5));
  color *= mix(0.55, 1.0, vignette);

  // VISUAL-P1-008: Show-Szene (Bild/Clip) als Textur \xFCber das Feld legen.
  // Cover-Fit: die sichtbare UV-Spanne wird von der CPU aus Canvas- und
  // Medien-Seitenverh\xE4ltnis berechnet (kein Verzerren). Bei einem Szenenwechsel
  // blendet u_sceneMix von der vorherigen (A) zur aktuellen Szene (B).
  if (u_sceneAmount > 0.0) {
    vec2 uvA = (v_uv - 0.5) * u_sceneSpanA + 0.5;
    vec2 uvB = (v_uv - 0.5) * u_sceneSpanB + 0.5;
    vec3 scenePrev = texture2D(u_sceneA, clamp(uvA, 0.001, 0.999)).rgb;
    vec3 sceneCur = texture2D(u_sceneB, clamp(uvB, 0.001, 0.999)).rgb;
    vec3 scene = mix(sceneCur, blendMode(sceneCur, scenePrev, u_sceneBlend), clamp(u_sceneTop, 0.0, 1.0));
    color = mix(color, scene, clamp(u_sceneAmount, 0.0, 1.0));
  }

  gl_FragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}`;
  }
  var clamp014 = (v) => Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
  var safeSide = (v) => Number.isFinite(v) && v > 0 ? Math.max(1, Math.round(v)) : 1;
  function packUniforms(preset, params2, opts) {
    const palette = (preset.palette?.colors ?? []).slice(0, MAX_SHADER_COLORS);
    const colors = [];
    for (let i = 0; i < MAX_SHADER_COLORS; i++) {
      const c = palette[i] ?? palette[palette.length - 1] ?? [0, 0, 0];
      colors.push(clamp014(c[0]), clamp014(c[1]), clamp014(c[2]));
    }
    return {
      // Test tests/webglRenderer.test.ts hat aufgedeckt: `Math.round(NaN)` ergab
      // eine NaN-Resolution → nichts würde gezeichnet. Jetzt abgesichert.
      resolution: [safeSide(opts.width), safeSide(opts.height)],
      time: Number.isFinite(opts.timeS) ? opts.timeS : 0,
      zoom: Number.isFinite(params2.zoom) ? Math.min(4, Math.max(0.05, params2.zoom)) : 1,
      rotation: Number.isFinite(params2.rotation) ? params2.rotation * Math.PI / 180 : 0,
      warp: clamp014(params2.warp),
      // 0..360 Grad → 0..2π
      hue: Number.isFinite(params2.hue) ? (params2.hue % 360 + 360) % 360 * (Math.PI / 180) : 0,
      flow: Number.isFinite(params2.flow) ? Math.min(4, Math.max(0, params2.flow)) : 0.5,
      brightness: Number.isFinite(params2.brightness) ? Math.min(2, Math.max(0, params2.brightness)) : 1,
      contrast: Number.isFinite(params2.contrast) ? Math.min(3, Math.max(0, params2.contrast)) : 1,
      displacement: clamp014(params2.displacement),
      glow: clamp014(params2.glow),
      symmetry: Number.isFinite(params2.symmetry) ? Math.min(16, Math.max(1, Math.round(params2.symmetry))) : 1,
      colorCount: Math.max(1, palette.length || 1),
      colors
    };
  }
  function mediaSize(source) {
    if (!source) return [0, 0];
    const m = source;
    const w = m.videoWidth ?? m.naturalWidth ?? m.width ?? 0;
    const h = m.videoHeight ?? m.naturalHeight ?? m.height ?? 0;
    return [Number.isFinite(w) && w > 0 ? w : 0, Number.isFinite(h) && h > 0 ? h : 0];
  }
  function sceneCoverSpan(canvasWidth, canvasHeight, mediaWidth, mediaHeight) {
    const cw = safeSide(canvasWidth);
    const ch = safeSide(canvasHeight);
    const mw = Number.isFinite(mediaWidth) && mediaWidth > 0 ? mediaWidth : 0;
    const mh = Number.isFinite(mediaHeight) && mediaHeight > 0 ? mediaHeight : 0;
    if (mw === 0 || mh === 0) return [1, 1];
    const canvasAspect = cw / ch;
    const mediaAspect = mw / mh;
    return canvasAspect >= mediaAspect ? [1, mediaAspect / canvasAspect] : [canvasAspect / mediaAspect, 1];
  }
  function compile(gl, type, source) {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      console.warn("[visual:webgl] Shader-Kompilierung fehlgeschlagen:", String(gl.getShaderInfoLog(shader)).slice(0, 200));
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }
  function createWebGLVisualRenderer(canvas2) {
    if (typeof canvas2?.getContext !== "function") return null;
    let gl = null;
    let kind = "webgl";
    try {
      gl = canvas2.getContext("webgl2", { antialias: false, alpha: false, powerPreference: "high-performance" });
      if (gl) kind = "webgl2";
      if (!gl) {
        gl = canvas2.getContext("webgl", { antialias: false, alpha: false });
        kind = "webgl";
      }
    } catch {
      return null;
    }
    if (!gl) return null;
    const vs = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SOURCE);
    const fs = compile(gl, gl.FRAGMENT_SHADER, buildFragmentShader());
    const program = gl.createProgram();
    if (!vs || !fs || !program) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      return null;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.bindAttribLocation(program, 0, "a_pos");
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.warn("[visual:webgl] Programm-Link fehlgeschlagen:", String(gl.getProgramInfoLog(program)).slice(0, 200));
      return null;
    }
    gl.useProgram(program);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const aPos = gl.getAttribLocation(program, "a_pos");
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
    const uniformOf = (name) => gl.getUniformLocation(program, name);
    const u = {
      resolution: uniformOf("u_resolution"),
      time: uniformOf("u_time"),
      zoom: uniformOf("u_zoom"),
      rotation: uniformOf("u_rotation"),
      warp: uniformOf("u_warp"),
      hue: uniformOf("u_hue"),
      flow: uniformOf("u_flow"),
      brightness: uniformOf("u_brightness"),
      contrast: uniformOf("u_contrast"),
      displacement: uniformOf("u_displacement"),
      glow: uniformOf("u_glow"),
      symmetry: uniformOf("u_symmetry"),
      colorCount: uniformOf("u_colorCount"),
      colors: Array.from({ length: MAX_SHADER_COLORS }, (_, i) => uniformOf(`u_color${i}`)),
      sceneA: uniformOf("u_sceneA"),
      sceneB: uniformOf("u_sceneB"),
      sceneMix: uniformOf("u_sceneMix"),
      sceneTop: uniformOf("u_sceneTop"),
      sceneBlend: uniformOf("u_sceneBlend"),
      sceneAmount: uniformOf("u_sceneAmount"),
      sceneSpanA: uniformOf("u_sceneSpanA"),
      sceneSpanB: uniformOf("u_sceneSpanB")
    };
    let width = canvas2.width || 1;
    let height = canvas2.height || 1;
    const makeTexture = () => {
      const tex = gl.createTexture();
      if (!tex) return null;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
      return tex;
    };
    const overlayPass = createOverlayPass(gl);
    gl.useProgram(program);
    const sceneTextureA = makeTexture();
    const sceneTextureB = makeTexture();
    let uploadedA = null;
    let uploadedB = null;
    const isVideoSource = (s) => typeof HTMLVideoElement !== "undefined" && s instanceof HTMLVideoElement;
    const upload = (tex, unit, source) => {
      const [mw, mh] = mediaSize(source);
      if (!tex || mw === 0 || mh === 0) return false;
      try {
        gl.activeTexture(unit);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      } catch {
        return false;
      }
      return true;
    };
    return {
      kind,
      resize(nextWidth, nextHeight) {
        const w = Math.max(1, Math.round(nextWidth));
        const h = Math.max(1, Math.round(nextHeight));
        if (w === width && h === height) return;
        width = w;
        height = h;
        canvas2.width = w;
        canvas2.height = h;
        gl.viewport(0, 0, w, h);
      },
      setOverlay(source) {
        overlayPass?.set(source);
      },
      render(preset, params2, timeS, scene = null, extras) {
        const values = packUniforms(preset, params2, { timeS, width, height });
        gl.viewport(0, 0, width, height);
        gl.uniform2f(u.resolution, values.resolution[0], values.resolution[1]);
        gl.uniform1f(u.time, values.time);
        gl.uniform1f(u.zoom, values.zoom);
        gl.uniform1f(u.rotation, values.rotation);
        gl.uniform1f(u.warp, values.warp);
        gl.uniform1f(u.hue, values.hue);
        gl.uniform1f(u.flow, values.flow);
        gl.uniform1f(u.brightness, values.brightness);
        gl.uniform1f(u.contrast, values.contrast);
        gl.uniform1f(u.displacement, values.displacement);
        gl.uniform1f(u.glow, values.glow);
        gl.uniform1f(u.symmetry, values.symmetry);
        gl.uniform1f(u.colorCount, values.colorCount);
        for (let i = 0; i < MAX_SHADER_COLORS; i++) {
          const base = i * 3;
          gl.uniform3f(u.colors[i], values.colors[base], values.colors[base + 1], values.colors[base + 2]);
        }
        let sceneAmount = 0;
        let mix = 1;
        let topOp = 0;
        let blend = 0;
        let spanA = [1, 1];
        let spanB = [1, 1];
        if (scene?.current) {
          if ((isVideoSource(scene.current) || uploadedB !== scene.current) && upload(sceneTextureB, gl.TEXTURE1, scene.current)) {
            uploadedB = scene.current;
          }
          if (uploadedB === scene.current) {
            const [mw, mh] = mediaSize(scene.current);
            spanB = sceneCoverSpan(width, height, mw, mh);
            sceneAmount = 1;
            const previous = scene.previous ?? null;
            if (previous) {
              if ((isVideoSource(previous) || uploadedA !== previous) && upload(sceneTextureA, gl.TEXTURE0, previous)) {
                uploadedA = previous;
              }
              if (uploadedA === previous) {
                const [pw, ph] = mediaSize(previous);
                spanA = sceneCoverSpan(width, height, pw, ph);
                mix = typeof scene.mix === "number" && Number.isFinite(scene.mix) ? Math.max(0, Math.min(1, scene.mix)) : 1;
                topOp = typeof scene.topOpacity === "number" && Number.isFinite(scene.topOpacity) ? Math.max(0, Math.min(1, scene.topOpacity)) : 1 - mix;
                blend = typeof scene.blend === "number" && Number.isFinite(scene.blend) ? Math.max(0, Math.min(5, Math.round(scene.blend))) : 0;
              }
            }
          }
        }
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, sceneTextureA);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, sceneTextureB);
        gl.uniform1i(u.sceneA, 0);
        gl.uniform1i(u.sceneB, 1);
        gl.uniform1f(u.sceneMix, mix);
        gl.uniform1f(u.sceneTop, topOp);
        gl.uniform1f(u.sceneBlend, blend);
        gl.uniform1f(u.sceneAmount, sceneAmount);
        gl.uniform2f(u.sceneSpanA, spanA[0], spanA[1]);
        gl.uniform2f(u.sceneSpanB, spanB[0], spanB[1]);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        overlayPass?.draw(extras?.overlayOpacity ?? 0, width, height, program);
      },
      dispose() {
        overlayPass?.dispose();
        try {
          gl.deleteTexture(sceneTextureA);
          gl.deleteTexture(sceneTextureB);
          gl.deleteBuffer(buffer);
          gl.deleteProgram(program);
          gl.deleteShader(vs);
          gl.deleteShader(fs);
        } catch {
        }
      }
    };
  }

  // src/core/visual/mediaFx.ts
  var VERTEX4 = `attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;
  var FRAGMENT3 = `precision highp float;
varying vec2 v_uv;
uniform sampler2D u_a;
uniform sampler2D u_b;
uniform float u_topOp;
uniform float u_blend;
uniform vec3 u_tint;
uniform float u_tintAmt;
uniform float u_hasA;
uniform float u_fadeIn;
uniform vec2 u_spanA;
uniform vec2 u_spanB;
uniform vec2 u_res;
uniform float u_time;
uniform float u_zoom;
uniform float u_rot;
uniform float u_hue;
uniform float u_bright;
uniform float u_contrast;
uniform float u_glow;
uniform float u_split;
uniform float u_glitch;
uniform float u_warp;
uniform float u_sym;
uniform float u_kaleido;

float hash(float n) { return fract(sin(n * 12.9898) * 43758.5453); }

vec3 hueRotate(vec3 color, float angle) {
  float s = sin(angle);
  float c = cos(angle);
  mat3 m = mat3(
    0.299 + 0.701 * c + 0.168 * s, 0.587 - 0.587 * c + 0.330 * s, 0.114 - 0.114 * c - 0.497 * s,
    0.299 - 0.299 * c - 0.328 * s, 0.587 + 0.413 * c + 0.035 * s, 0.114 - 0.114 * c + 0.292 * s,
    0.299 - 0.300 * c + 1.250 * s, 0.587 - 0.588 * c - 1.050 * s, 0.114 + 0.886 * c - 0.203 * s
  );
  return clamp(color * m, 0.0, 1.0);
}

// V8.2 Mischmodi (Basis b, obere Ebene a); gleiche Formeln wie blendChannel in layerBlend.ts.
vec3 blendMode(vec3 b, vec3 a, float mode) {
  if (mode < 0.5) return a;
  if (mode < 1.5) return min(b + a, 1.0);
  if (mode < 2.5) return 1.0 - (1.0 - b) * (1.0 - a);
  if (mode < 3.5) return b * a;
  if (mode < 4.5) return abs(b - a);
  return mix(2.0 * b * a, 1.0 - 2.0 * (1.0 - b) * (1.0 - a), step(0.5, b));
}

vec3 media(sampler2D tex, vec2 span, vec2 p) {
  return texture2D(tex, clamp(p * span + 0.5, 0.001, 0.999)).rgb;
}

// Bildraum-Verformung: Zoom, Drehung, Welle, Kaleidoskop (p in Seitenverh\xE4ltnis-Einheiten).
vec2 distort(vec2 p) {
  p /= max(u_zoom, 0.2);
  float c = cos(u_rot);
  float s = sin(u_rot);
  p = mat2(c, -s, s, c) * p;
  p += u_warp * 0.02 * vec2(sin(p.y * 12.0 + u_time * 1.7), cos(p.x * 12.0 + u_time * 1.3));
  if (u_kaleido > 0.001) {
    float ang = atan(p.y, p.x);
    float rad = length(p);
    float sector = 6.28318530718 / max(u_sym, 1.0);
    ang = abs(mod(ang + sector * 0.5, sector) - sector * 0.5);
    p = mix(p, vec2(cos(ang), sin(ang)) * rad, u_kaleido);
  }
  return p;
}

vec3 grade(sampler2D tex, vec2 span, vec2 p0) {
  vec2 p = p0;
  float band = floor(v_uv.y * 24.0) + floor(u_time * 12.0);
  if (u_glitch > 0.0 && hash(band) > 1.0 - u_glitch * 0.5) {
    p.x += (hash(band + 3.0) - 0.5) * 0.12 * u_glitch;
  }
  vec2 q = distort(p);
  vec2 dir = normalize(q + vec2(1e-4)) * u_split;
  vec3 col = vec3(media(tex, span, q + dir).r, media(tex, span, q).g, media(tex, span, q - dir).b);
  float r = 0.012;
  vec3 blur = (media(tex, span, q + vec2(r, 0.0)) + media(tex, span, q - vec2(r, 0.0)) +
               media(tex, span, q + vec2(0.0, r)) + media(tex, span, q - vec2(0.0, r))) * 0.25;
  col += max(blur - 0.5, 0.0) * u_glow * 1.6;
  return col;
}

void main() {
  float aspect = u_res.x / max(u_res.y, 1.0);
  // Medien-UV bleiben Cover-Fit; die Verformung arbeitet in Seitenverh\xE4ltnis-Einheiten.
  vec2 p = vec2((v_uv.x - 0.5) * aspect, v_uv.y - 0.5);
  vec3 b = grade(u_b, vec2(u_spanB.x / aspect, u_spanB.y), p);
  vec3 col = b;
  if (u_hasA > 0.5) {
    vec3 a = grade(u_a, vec2(u_spanA.x / aspect, u_spanA.y), p);
    col = mix(b, blendMode(b, a, u_blend), clamp(u_topOp, 0.0, 1.0));
  }
  col = hueRotate(col, u_hue);
  float lum = dot(col, vec3(0.299, 0.587, 0.114));
  col = mix(col, u_tint * (0.3 + 1.2 * lum), u_tintAmt);
  col = (col - 0.5) * u_contrast + 0.5;
  col *= u_bright * u_fadeIn;
  col *= mix(0.7, 1.0, smoothstep(1.2, 0.2, length(v_uv - 0.5) * 1.6));
  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;
  var UNIFORMS2 = [
    "u_a",
    "u_b",
    "u_topOp",
    "u_blend",
    "u_tint",
    "u_tintAmt",
    "u_hasA",
    "u_fadeIn",
    "u_spanA",
    "u_spanB",
    "u_res",
    "u_time",
    "u_zoom",
    "u_rot",
    "u_hue",
    "u_bright",
    "u_contrast",
    "u_glow",
    "u_split",
    "u_glitch",
    "u_warp",
    "u_sym",
    "u_kaleido"
  ];
  function mediaFxValues(preset, params2, f, timeS) {
    const energy = clamp01(f.energy);
    const hueDeg = ((params2.hue - preset.palette.hueBase) % 360 + 360) % 360;
    return {
      zoom: Math.min(1.3, 1.04 + f.bass * 0.1 + f.onset * 0.06 + 0.03 * Math.sin(timeS * 0.2)),
      rot: 0.025 * Math.sin(timeS * 0.4) + f.onset * 0.03 * Math.sin(timeS * 7) + f.treble * 0.02 * Math.sin(timeS * 3),
      hue: hueDeg * Math.PI / 180 * 0.25,
      bright: 0.75 + 0.5 * clamp01(params2.brightness),
      contrast: 0.9 + 0.3 * clamp01(params2.contrast),
      glow: clamp01(params2.glow),
      split: f.onset * 0.012 + f.bass * 4e-3,
      glitch: Math.max(0, Math.min(1, (f.onset - 0.75) / 0.25)),
      warp: clamp01(params2.warp),
      sym: Math.max(1, params2.symmetry),
      kaleido: params2.symmetry > 1 ? clamp01(0.25 + 0.75 * energy) * 0.85 : 0
    };
  }
  function createMediaFxRenderer(canvas2) {
    if (typeof canvas2?.getContext !== "function") return null;
    let kind = "webgl2";
    let gl = canvas2.getContext("webgl2", { antialias: false, alpha: false, preserveDrawingBuffer: false });
    if (!gl) {
      kind = "webgl";
      gl = canvas2.getContext("webgl", { antialias: false, alpha: false });
    }
    if (!gl) return null;
    const ctx = gl;
    const compile2 = (type, source) => {
      const shader = ctx.createShader(type);
      if (!shader) return null;
      ctx.shaderSource(shader, source);
      ctx.compileShader(shader);
      if (!ctx.getShaderParameter(shader, ctx.COMPILE_STATUS)) {
        console.warn("[visual:mediafx] Shader-Kompilierung fehlgeschlagen:", String(ctx.getShaderInfoLog(shader)).slice(0, 200));
        return null;
      }
      return shader;
    };
    const vs = compile2(ctx.VERTEX_SHADER, VERTEX4);
    const fs = compile2(ctx.FRAGMENT_SHADER, FRAGMENT3);
    const program = ctx.createProgram();
    if (!vs || !fs || !program) return null;
    ctx.attachShader(program, vs);
    ctx.attachShader(program, fs);
    ctx.bindAttribLocation(program, 0, "a_pos");
    ctx.linkProgram(program);
    if (!ctx.getProgramParameter(program, ctx.LINK_STATUS)) return null;
    ctx.useProgram(program);
    const buffer = ctx.createBuffer();
    ctx.bindBuffer(ctx.ARRAY_BUFFER, buffer);
    ctx.bufferData(ctx.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), ctx.STATIC_DRAW);
    ctx.enableVertexAttribArray(0);
    ctx.vertexAttribPointer(0, 2, ctx.FLOAT, false, 0, 0);
    const u = {};
    for (const name of UNIFORMS2) u[name] = ctx.getUniformLocation(program, name);
    const makeTexture = () => {
      const tex = ctx.createTexture();
      if (!tex) return null;
      ctx.bindTexture(ctx.TEXTURE_2D, tex);
      ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_WRAP_S, ctx.CLAMP_TO_EDGE);
      ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_WRAP_T, ctx.CLAMP_TO_EDGE);
      ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_MIN_FILTER, ctx.LINEAR);
      ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_MAG_FILTER, ctx.LINEAR);
      ctx.texImage2D(ctx.TEXTURE_2D, 0, ctx.RGBA, 1, 1, 0, ctx.RGBA, ctx.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
      return tex;
    };
    const textureA = makeTexture();
    const textureB = makeTexture();
    let uploadedA = null;
    let uploadedB = null;
    let width = canvas2.width;
    let height = canvas2.height;
    const chain = createEffectChain(ctx, width, height);
    const overlayPass = createOverlayPass(ctx);
    ctx.useProgram(program);
    const isVideo = (s) => typeof HTMLVideoElement !== "undefined" && s instanceof HTMLVideoElement;
    const upload = (tex, unit, source) => {
      const [mw, mh] = mediaSize(source);
      if (!tex || mw === 0 || mh === 0) return false;
      try {
        ctx.activeTexture(unit);
        ctx.bindTexture(ctx.TEXTURE_2D, tex);
        ctx.pixelStorei(ctx.UNPACK_FLIP_Y_WEBGL, true);
        ctx.texImage2D(ctx.TEXTURE_2D, 0, ctx.RGBA, ctx.RGBA, ctx.UNSIGNED_BYTE, source);
      } catch {
        return false;
      }
      return true;
    };
    return {
      kind,
      resize(nextWidth, nextHeight) {
        width = Math.max(1, Math.round(nextWidth));
        height = Math.max(1, Math.round(nextHeight));
        canvas2.width = width;
        canvas2.height = height;
        ctx.viewport(0, 0, width, height);
        chain?.resize(width, height);
      },
      compiledEffects() {
        return chain ? chain.compiled() : [];
      },
      setOverlay(source) {
        overlayPass?.set(source);
      },
      render(preset, params2, features, timeS, scene, picks = [], seed = 0, extras) {
        const v = mediaFxValues(preset, params2, features, timeS);
        const useChain = !!chain && picks.length > 0;
        ctx.useProgram(program);
        if (useChain) chain.beginBase();
        else ctx.bindFramebuffer(ctx.FRAMEBUFFER, null);
        ctx.viewport(0, 0, width, height);
        ctx.uniform2f(u.u_res, width, height);
        ctx.uniform1f(u.u_time, timeS);
        ctx.uniform1f(u.u_zoom, v.zoom);
        ctx.uniform1f(u.u_rot, v.rot);
        ctx.uniform1f(u.u_hue, v.hue);
        ctx.uniform1f(u.u_bright, v.bright);
        ctx.uniform1f(u.u_contrast, v.contrast);
        ctx.uniform1f(u.u_glow, v.glow);
        ctx.uniform1f(u.u_split, v.split);
        ctx.uniform1f(u.u_glitch, v.glitch);
        ctx.uniform1f(u.u_warp, v.warp);
        ctx.uniform1f(u.u_sym, v.sym);
        ctx.uniform1f(u.u_kaleido, v.kaleido);
        let ready = false;
        let hasA = 0;
        let topOp = 0;
        let blend = 0;
        let fadeIn = 1;
        let spanA = [1, 1];
        let spanB = [1, 1];
        const current = scene?.current ?? null;
        if (current) {
          if ((isVideo(current) || uploadedB !== current) && upload(textureB, ctx.TEXTURE1, current)) uploadedB = current;
          if (uploadedB === current) {
            ready = true;
            const [mw, mh] = mediaSize(current);
            spanB = sceneCoverSpan(width, height, mw, mh);
            const fade = typeof scene?.mix === "number" && Number.isFinite(scene.mix) ? Math.max(0, Math.min(1, scene.mix)) : 1;
            const previous = scene?.previous ?? null;
            if (previous) {
              if ((isVideo(previous) || uploadedA !== previous) && upload(textureA, ctx.TEXTURE0, previous)) uploadedA = previous;
              if (uploadedA === previous) {
                hasA = 1;
                topOp = typeof scene?.topOpacity === "number" && Number.isFinite(scene.topOpacity) ? Math.max(0, Math.min(1, scene.topOpacity)) : 1 - fade;
                blend = typeof scene?.blend === "number" && Number.isFinite(scene.blend) ? Math.max(0, Math.min(5, Math.round(scene.blend))) : 0;
                const [pw, ph] = mediaSize(previous);
                spanA = sceneCoverSpan(width, height, pw, ph);
              }
            }
            if (!hasA) fadeIn = fade;
          }
        }
        ctx.uniform1f(u.u_hasA, hasA);
        ctx.uniform1f(u.u_topOp, topOp);
        ctx.uniform1f(u.u_blend, blend);
        const tint = extras?.tint;
        ctx.uniform3f(u.u_tint, tint?.[0] ?? 0, tint?.[1] ?? 0, tint?.[2] ?? 0);
        ctx.uniform1f(u.u_tintAmt, tint ? Math.max(0, Math.min(0.5, extras?.tintAmount ?? 0)) : 0);
        ctx.uniform1f(u.u_fadeIn, ready ? fadeIn : 0);
        ctx.uniform2f(u.u_spanA, spanA[0], spanA[1]);
        ctx.uniform2f(u.u_spanB, spanB[0], spanB[1]);
        ctx.activeTexture(ctx.TEXTURE0);
        ctx.bindTexture(ctx.TEXTURE_2D, textureA);
        ctx.activeTexture(ctx.TEXTURE1);
        ctx.bindTexture(ctx.TEXTURE_2D, textureB);
        ctx.uniform1i(u.u_a, 0);
        ctx.uniform1i(u.u_b, 1);
        ctx.drawArrays(ctx.TRIANGLES, 0, 3);
        if (useChain) {
          const colors = preset.palette.colors;
          chain.run(picks, { timeS, width, height, features, palette: colors.length > 4 ? colors.slice(0, 4) : colors, seed });
        }
        overlayPass?.draw(extras?.overlayOpacity ?? 0, width, height, program);
      },
      dispose() {
        chain?.dispose();
        try {
          ctx.deleteTexture(textureA);
          ctx.deleteTexture(textureB);
          overlayPass?.dispose();
          ctx.deleteBuffer(buffer);
          ctx.deleteProgram(program);
          ctx.deleteShader(vs);
          ctx.deleteShader(fs);
        } catch {
        }
      }
    };
  }

  // services/audiomonastry-ai-runtime/visual-src/podScene.ts
  var MEDIA_TIMEOUT_MS = 2e4;
  var SMOOTHING = 0.35;
  function loadImage(src) {
    return new Promise((resolve2, reject) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      const timer = setTimeout(() => reject(new Error("image timeout")), MEDIA_TIMEOUT_MS);
      img.onload = () => {
        clearTimeout(timer);
        resolve2(img);
      };
      img.onerror = () => {
        clearTimeout(timer);
        reject(new Error("image error"));
      };
      img.src = src;
    });
  }
  function loadVideo(src) {
    return new Promise((resolve2, reject) => {
      const video = document.createElement("video");
      video.crossOrigin = "anonymous";
      video.muted = true;
      video.loop = true;
      video.playsInline = true;
      video.preload = "auto";
      const timer = setTimeout(() => reject(new Error("video timeout")), MEDIA_TIMEOUT_MS);
      video.onloadeddata = () => {
        clearTimeout(timer);
        void video.play().catch(() => void 0);
        resolve2(video);
      };
      video.onerror = () => {
        clearTimeout(timer);
        reject(new Error("video error"));
      };
      video.src = src;
    });
  }
  var canvas = null;
  var renderer = null;
  var fx = null;
  var cfg = null;
  var scenes = [];
  var media = [];
  var state = null;
  var params = null;
  var skipped = 0;
  var effectMode = "auto";
  var maxEffects = 3;
  var director = createDirector();
  var autopilot = null;
  var prevSceneIdx = -1;
  var overlayCanvas = null;
  var overlayRevision = -1;
  var logoImage = null;
  var lastTimeS = 0;
  var showCache = null;
  var MAX_INFLIGHT = 2;
  var STATS_EVERY_MS = 250;
  var stream = null;
  var packer = null;
  var rawPending = null;
  var rawNextSlot = 0;
  function rendererName(gl) {
    if (!gl) return "none";
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const name = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    return String(name);
  }
  async function init(config) {
    dispose();
    cfg = config;
    canvas = document.getElementById("stage");
    if (!canvas) throw new Error("stage canvas missing");
    canvas.width = config.width;
    canvas.height = config.height;
    scenes = [];
    media = [];
    skipped = 0;
    for (const scene of config.scenes) {
      try {
        media.push(scene.kind === "clip" ? await loadVideo(scene.src) : await loadImage(scene.src));
        scenes.push(scene);
      } catch {
        skipped += 1;
      }
    }
    if (scenes.length > 0) {
      fx = createMediaFxRenderer(canvas);
      if (!fx) throw new Error("WebGL unavailable");
      fx.resize(config.width, config.height);
    } else {
      renderer = createWebGLVisualRenderer(canvas);
      if (!renderer) throw new Error("WebGL unavailable");
      renderer.resize(config.width, config.height);
    }
    const probe = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    state = createShowState(0, 0, 0, config.seed ?? void 0);
    params = null;
    prevSceneIdx = -1;
    overlayRevision = -1;
    showCache = null;
    autopilot = config.autopilot === false ? null : new VisualAutopilot(config.seed ?? 0);
    if (autopilot) {
      logoImage = null;
      const track = config.track;
      if (track?.logoSrc) {
        try {
          logoImage = await loadImage(track.logoSrc);
        } catch {
          logoImage = null;
        }
      }
      autopilot.setTrack(buildTrack(track, logoImage !== null), 0);
    }
    setEffects(config.effects ?? "auto", config.maxEffects);
    return { renderer: `${(fx ?? renderer).kind}:${rendererName(probe)}`, loadedScenes: scenes.length, skippedScenes: skipped };
  }
  function buildTrack(track, hasLogo) {
    const out = { artist: track?.artist, title: track?.title, key: track?.key, hasLogo };
    if (!track?.key) {
      const firstImage = media.find((m) => m instanceof HTMLImageElement);
      if (firstImage) {
        try {
          const c = document.createElement("canvas");
          c.width = 24;
          c.height = 24;
          const g = c.getContext("2d");
          if (g) {
            g.drawImage(firstImage, 0, 0, 24, 24);
            out.coverPixels = g.getImageData(0, 0, 24, 24).data;
          }
        } catch {
        }
      }
    }
    return out;
  }
  async function setTrack(track) {
    if (!autopilot || !cfg) return;
    logoImage = null;
    if (track?.logoSrc) {
      try {
        logoImage = await loadImage(track.logoSrc);
      } catch {
        logoImage = null;
      }
    }
    autopilot.setTrack(track ? buildTrack(track, logoImage !== null) : null, lastTimeS);
    overlayRevision = -1;
  }
  function setLook(look) {
    if (!cfg) return;
    if (look.presetId !== void 0) cfg.presetId = look.presetId ?? void 0;
    if (look.show) cfg.show = { ...cfg.show ?? {}, ...look.show };
  }
  function setEffects(mode, max) {
    effectMode = mode;
    if (typeof max === "number" && Number.isFinite(max)) maxEffects = Math.max(1, Math.min(4, Math.round(max)));
    director = createDirector();
  }
  function frame(raw, index, jpegQuality = 0.9, profile = false) {
    if (!cfg || !canvas || !(renderer || fx) || !state) throw new Error("not initialised");
    const nowMs = index * 1e3 / cfg.fps;
    const timeS = nowMs / 1e3;
    lastTimeS = timeS;
    const features = normalizeFeatures(raw);
    const auto = autopilot;
    let showOpts = cfg.show;
    if (auto) {
      const ph = auto.currentPhase;
      if (!showCache || showCache.phase !== ph.id || showCache.base !== cfg.show) {
        showCache = { phase: ph.id, base: cfg.show, merged: { ...ph.show, ...cfg.show ?? {} } };
      }
      showOpts = showCache.merged;
    }
    const fadeS = showOpts?.fadeS ?? 0.8;
    let sceneFrame = null;
    let tick = { sceneIndex: -1, advanced: false, reason: null, fade: 1 };
    let elapsedS = 0;
    if (scenes.length > 0) {
      const previousIndex = state.index;
      const result = tickShow(state, scenes, features, nowMs, showOpts);
      state = result.state;
      if (result.advanced) prevSceneIdx = previousIndex;
      elapsedS = result.elapsedS;
      const current = media[result.sceneIndex] ?? null;
      const fade = showFade(state, nowMs, showOpts);
      const previous = fade < 1 ? media[previousIndex] ?? null : null;
      sceneFrame = { current, previous: previous !== current ? previous : null, mix: fade };
      tick = { sceneIndex: result.sceneIndex, advanced: result.advanced, reason: result.reason, fade };
    }
    let basePreset = presetById(cfg.presetId ?? "");
    let overlayOpacity = 0;
    let tint;
    let tintAmount = 0;
    let effectsMax = maxEffects;
    if (auto) {
      const kind = scenes[tick.sceneIndex]?.kind;
      const currentMedia = media[tick.sceneIndex];
      const video = kind === "clip" && currentMedia instanceof HTMLVideoElement ? currentMedia : null;
      const af = auto.step(features, timeS, { index: tick.sceneIndex, kind, fade: tick.fade, elapsedS, fadeS, clipPosS: video ? video.currentTime : 0 }, cfg.presetId ? basePreset : null);
      basePreset = af.preset;
      effectsMax = af.phase.maxEffects;
      if (video) applyClipAction(video, af.clip);
      if (sceneFrame) {
        const prev = af.layer.needsPrevious && prevSceneIdx >= 0 ? media[prevSceneIdx] ?? null : null;
        sceneFrame.previous = prev && prev !== sceneFrame.current ? prev : null;
        sceneFrame.blend = blendIndex(af.layer.mode);
        sceneFrame.topOpacity = af.layer.topOpacity;
      }
      if (auto.paletteSource) {
        tint = af.palette[0];
        tintAmount = 0.2;
      }
      const overlayTarget = fx ?? renderer;
      if (overlayTarget && af.text.revision !== overlayRevision) {
        overlayRevision = af.text.revision;
        if (!overlayCanvas) overlayCanvas = document.createElement("canvas");
        overlayCanvas.width = cfg.width;
        overlayCanvas.height = cfg.height;
        const g = overlayCanvas.getContext("2d");
        if (g) {
          drawTextLayer(g, cfg.width, cfg.height, af.text, logoImage ? { img: logoImage, width: logoImage.naturalWidth, height: logoImage.naturalHeight } : null, af.palette[0] ?? [1, 1, 1]);
          overlayTarget.setOverlay(overlayCanvas);
        }
      }
      overlayOpacity = af.text.opacity;
    }
    const preset = basePreset;
    const role = cfg.layerRoles === false ? features : applyLayerRole(features, scenes[tick.sceneIndex]?.kind);
    const target = mapAudioToParams(role, preset, timeS);
    params = params ? blendParams(params, target, SMOOTHING) : target;
    const drawParams = auto ? auto.modulateParams(params, features) : params;
    let picks = [];
    if (effectMode === "off" || !fx) {
      picks = [];
    } else if (Array.isArray(effectMode)) {
      picks = orderPicks(effectMode.map((e) => ({ id: e.id, amount: typeof e.amount === "number" ? e.amount : 0.7 })));
    } else {
      const directed = directEffects(director, features, nowMs, auto ? auto.directorKey : String(tick.sceneIndex), { max: effectsMax, seed: cfg.seed ?? 0 });
      director = directed.state;
      picks = auto ? auto.modulate(directed.picks, features) : directed.picks;
    }
    const t0 = profile ? performance.now() : 0;
    if (fx) fx.render(preset, drawParams, features, timeS, sceneFrame, picks, cfg.seed ?? 0, auto ? { tint, tintAmount, overlayOpacity } : void 0);
    else renderer?.render(preset, drawParams, timeS, sceneFrame, { overlayOpacity });
    let renderMs = 0;
    if (profile) {
      (canvas.getContext("webgl2") ?? canvas.getContext("webgl"))?.finish();
      renderMs = performance.now() - t0;
    }
    const t1 = profile ? performance.now() : 0;
    const jpeg = jpegQuality > 0 ? canvas.toDataURL("image/jpeg", jpegQuality) : null;
    const info = { ...tick, skippedScenes: skipped, effects: picks.map((p) => p.id) };
    return profile ? { info, jpeg, timing: { renderMs, encodeMs: performance.now() - t1 } } : { info, jpeg };
  }
  function blobBase64(source, quality) {
    return new Promise((resolve2, reject) => {
      source.toBlob((blob) => {
        if (!blob) {
          reject(new Error("toBlob failed"));
          return;
        }
        const reader = new FileReader();
        reader.onload = () => resolve2(String(reader.result).split(",", 2)[1] ?? "");
        reader.onerror = () => reject(new Error("read failed"));
        reader.readAsDataURL(blob);
      }, "image/jpeg", quality);
    });
  }
  async function burst(raw, startIndex, count, jpegQuality = 0.8) {
    if (!canvas) throw new Error("not initialised");
    const total0 = performance.now();
    let renderMs = 0;
    const pending = [];
    for (let i = 0; i < count; i += 1) {
      const r0 = performance.now();
      frame(raw, startIndex + i, 0);
      renderMs += performance.now() - r0;
      pending.push(blobBase64(canvas, jpegQuality));
    }
    const jpegs = await Promise.all(pending);
    return { jpegs, totalMs: performance.now() - total0, renderMs };
  }
  function ensurePacker() {
    if (packer) return packer;
    if (!canvas || !cfg || !fx) return null;
    const gl = canvas.getContext("webgl2");
    if (!gl) return null;
    packer = createI420Packer(gl, cfg.width, cfg.height);
    return packer;
  }
  function openSink(url, onFeatures) {
    return new Promise((resolve2, reject) => {
      const ws = openBrowserWebSocket(url);
      ws.binaryType = "arraybuffer";
      const state2 = { ws, url, inflight: 0, error: null, wake: [], sentAt: [], ackMs: 0 };
      const notify = () => {
        for (const wake of state2.wake.splice(0)) wake();
      };
      ws.onopen = () => resolve2(state2);
      ws.onmessage = (event) => {
        if (typeof event.data === "string") {
          try {
            const parsed = JSON.parse(event.data);
            if (parsed && typeof parsed === "object") onFeatures(parsed);
          } catch {
          }
          return;
        }
        state2.inflight = Math.max(0, state2.inflight - 1);
        const sent = state2.sentAt.shift();
        if (sent !== void 0) {
          const ms = performance.now() - sent;
          state2.ackMs = state2.ackMs === 0 ? ms : state2.ackMs * 0.9 + ms * 0.1;
        }
        notify();
      };
      ws.onerror = () => {
        state2.error = state2.error ?? "frame sink error";
        notify();
        reject(new Error("frame sink error"));
      };
      ws.onclose = (event) => {
        state2.error = state2.error ?? "frame sink closed " + event.code;
        notify();
      };
    });
  }
  async function sendToSink(state2, bytes) {
    const t0 = performance.now();
    while (state2.inflight >= MAX_INFLIGHT && !state2.error) await new Promise((resolve2) => state2.wake.push(resolve2));
    if (state2.error) throw new Error(state2.error);
    state2.ws.send(bytes);
    state2.inflight += 1;
    state2.sentAt.push(performance.now());
    return performance.now() - t0;
  }
  function rawSupported() {
    return ensurePacker() !== null;
  }
  var sleep = (ms) => new Promise((resolve2) => setTimeout(resolve2, ms));
  async function runStream(st) {
    const p = ensurePacker();
    if (!p || !cfg) return;
    const interval = 1e3 / cfg.fps;
    let deadline = performance.now();
    let nextStats = deadline;
    const ema = (old, value) => old === 0 ? value : old * 0.9 + value * 0.1;
    try {
      while (st.running) {
        const begin = performance.now();
        const { info } = frame(st.features, st.index, 0);
        const slot = rawNextSlot;
        rawNextSlot ^= 1;
        p.issue(slot);
        const issued = performance.now();
        st.timing.renderIssueMs = ema(st.timing.renderIssueMs, issued - begin);
        if (rawPending !== null) {
          const bytes = await p.fetch(rawPending);
          st.timing.fenceMs = ema(st.timing.fenceMs, performance.now() - issued);
          st.timing.getMs = ema(st.timing.getMs, p.lastGetMs);
          st.timing.sendWaitMs = ema(st.timing.sendWaitMs, await sendToSink(st.sink, bytes));
        }
        rawPending = slot;
        st.index += 1;
        st.frames += 1;
        st.info = info;
        const done = performance.now();
        st.lastFrameMs = done - begin;
        deadline += interval;
        const pause = deadline - done;
        if (pause > 0) {
          await sleep(pause);
        } else {
          st.late += 1;
          deadline = done;
          await sleep(0);
        }
        if (done >= nextStats && st.sink.ws.readyState === WebSocket.OPEN) {
          nextStats = done + STATS_EVERY_MS;
          st.sink.ws.send(JSON.stringify({
            type: "stats",
            frames: st.frames,
            late: st.late,
            lastFrameMs: Math.round(st.lastFrameMs * 10) / 10,
            sceneIndex: st.info?.sceneIndex ?? -1,
            effects: st.info?.effects ?? [],
            timing: { ...st.timing, ackMs: st.sink.ackMs, bufferedKB: Math.round(st.sink.ws.bufferedAmount / 1024) }
          }));
        }
      }
    } catch (error) {
      if (st.sink.ws.readyState === WebSocket.OPEN) {
        st.sink.ws.send(JSON.stringify({ type: "error", message: String(error?.message ?? error).slice(0, 300) }));
      }
      st.running = false;
    }
  }
  async function startStream(url) {
    stopStream();
    if (!ensurePacker()) throw new Error("raw path unsupported");
    const features = {};
    let current = null;
    const sinkState = await openSink(url, (next) => {
      if (current) current.features = next;
      else Object.assign(features, next);
    });
    current = {
      running: true,
      sink: sinkState,
      features,
      index: 0,
      frames: 0,
      late: 0,
      lastFrameMs: 0,
      info: null,
      timing: { renderIssueMs: 0, fenceMs: 0, getMs: 0, sendWaitMs: 0 }
    };
    stream = current;
    void runStream(current);
  }
  function stopStream() {
    if (!stream) return;
    stream.running = false;
    try {
      stream.sink.ws.close();
    } catch {
    }
    stream = null;
    rawPending = null;
    rawNextSlot = 0;
  }
  function rawSelfTest(raw, index) {
    const p = ensurePacker();
    if (!p || !canvas || !cfg) return null;
    frame(raw, index, 0);
    const gl = canvas.getContext("webgl2");
    const W = cfg.width;
    const H = cfg.height;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const rgba = new Uint8Array(W * H * 4);
    gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    const packed = p.readSync();
    const px = (x, r) => {
      const i = ((H - 1 - r) * W + x) * 4;
      return [rgba[i], rgba[i + 1], rgba[i + 2]];
    };
    let dY = 0, dU = 0, dV = 0;
    for (let r = 0; r < H; r += 1) {
      for (let x = 0; x < W; x += 1) {
        const [R, G, B] = px(x, r);
        const y = 16 + (65.481 * R + 128.553 * G + 24.966 * B) / 255;
        dY = Math.max(dY, Math.abs(y - packed[r * W + x]));
      }
    }
    const cw = W / 2;
    const plane = cw * H / 2;
    for (let cy = 0; cy < H / 2; cy += 1) {
      for (let cx = 0; cx < cw; cx += 1) {
        let R = 0, G = 0, B = 0;
        for (const [ox, oy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
          const c = px(2 * cx + ox, 2 * cy + oy);
          R += c[0];
          G += c[1];
          B += c[2];
        }
        R /= 4;
        G /= 4;
        B /= 4;
        const u = 128 + (-37.797 * R - 74.203 * G + 112 * B) / 255;
        const v = 128 + (112 * R - 93.786 * G - 18.214 * B) / 255;
        const o = W * H + cy * cw + cx;
        dU = Math.max(dU, Math.abs(u - packed[o]));
        dV = Math.max(dV, Math.abs(v - packed[o + plane]));
      }
    }
    return { maxDiffY: Math.round(dY * 10) / 10, maxDiffU: Math.round(dU * 10) / 10, maxDiffV: Math.round(dV * 10) / 10, bytes: packed.length };
  }
  function dispose() {
    stopStream();
    packer?.dispose();
    packer = null;
    rawPending = null;
    rawNextSlot = 0;
    renderer?.dispose();
    fx?.dispose();
    renderer = null;
    fx = null;
    for (const m of media) {
      if (m instanceof HTMLVideoElement) {
        m.pause();
        m.removeAttribute("src");
        m.load();
      }
    }
    media = [];
    scenes = [];
    state = null;
    params = null;
    autopilot = null;
    overlayCanvas = null;
    logoImage = null;
    showCache = null;
  }
  window.__vis = { init, frame, burst, rawSupported, startStream, stopStream, rawSelfTest, setEffects, setTrack, setLook, compiledEffects: () => fx ? fx.compiledEffects() : [], dispose };
})();
