/* Zarbang ConstellationMorphEngine — the star-to-UI particle field, the three morph stages and the brand-mark ripple.
   Dependency-free ES6 on top of the platform: HTML5 Canvas for the field, getBoundingClientRect for the vertices,
   IntersectionObserver for progressive reveal, MutationObserver for the cards site.js renders after fetch. It is
   loaded with defer, so the parsed document is complete before it runs and no markup depends on it to be readable:
   [data-morph-node] is styled as its FINAL (material) look, and this file is what pushes a node back to "scatter"
   before walking it forward again. If this file never executes, the page is exactly the published design.

   Two choreography modes, chosen from the document itself:
     - the standalone notice (main.standalone) runs one global sequence for every node, matching the blueprint:
       scatter -> blueprint at 950ms -> material at 2350ms.
     - the published page reveals per node: containers already on screen when the engine starts, then each one as
       IntersectionObserver carries it in.
   Both modes end in the same place, and a sweep four seconds after boot forces any on-screen node that is still
   scattered into the material stage, so a browser that lacks an API can never leave a visitor facing an invisible box. */
(() => {
  'use strict';

  const doc = document;
  const canvas = doc.getElementById('constellation-canvas');
  if (!canvas || typeof canvas.getContext !== 'function') return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const SCATTER = 'scatter';
  const BLUEPRINT = 'blueprint';
  const MATERIAL = 'material';
  const EASE = { scatter: 0.02, blueprint: 0.065, material: 0.045 };
  const JITTER = { scatter: 0, blueprint: 1.5, material: 0.6 };
  const LINK_DIST = { scatter: 68, blueprint: 92, material: 68 };
  const LINK_ALPHA = { scatter: 0.16, blueprint: 0.34, material: 0.14 };
  const RING_ALPHA = { scatter: 0.05, blueprint: 0.22, material: 0.08 };
  const RING_RADII = [190, 310, 440];
  const PARTICLE_COUNT = 240;
  const DOM_BOUND = 150;
  const CELL = 92;
  const REVEAL_AT = 0.16;
  const SETTLE_MS = 4000;
  const GOLD = '216, 184, 120';
  const SILVER = '243, 244, 246';
  const EMBLEM_X = 180;
  const EMBLEM_Y = 170;
  const RIPPLE_BAND = 45;

  const motion = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const isNotice = !!doc.querySelector('main.standalone');

  let reduced = !!(motion && motion.matches);
  let width = 0;
  let height = 0;
  let heroPhase = MATERIAL;
  let raf = 0;
  let queued = false;
  let started = false;

  const nodes = [];
  const timers = [];
  const particles = [];
  const mouse = { x: -9999, y: -9999 };
  let targets = [];

  for (let i = 0; i < PARTICLE_COUNT; i += 1) {
    const isGold = i % 3 === 0;
    particles.push({
      x: 0,
      y: 0,
      placed: false,
      vx: (Math.random() - 0.5) * 0.25,
      vy: (Math.random() - 0.5) * 0.25,
      r: isGold ? 1.5 + Math.random() * 0.7 : 1.0 + Math.random() * 0.8,
      isGold,
      phase: Math.random() * Math.PI * 2,
      boundToDom: i < DOM_BOUND,
      target: null
    });
  }

  function clamp(value, lo, hi) {
    return value < lo ? lo : value > hi ? hi : value;
  }

  function later(fn, ms) {
    const id = setTimeout(() => {
      const at = timers.indexOf(id);
      if (at > -1) timers.splice(at, 1);
      fn();
    }, ms);
    timers.push(id);
  }

  function cancelTimers() {
    while (timers.length) clearTimeout(timers.shift());
  }

  /* ---------- morph nodes ---------- */

  function isStage(value) {
    return value === SCATTER || value === BLUEPRINT || value === MATERIAL;
  }

  function stageNode(node, stage) {
    node.state = stage;
    node.el.setAttribute('data-morph-state', stage);
    refreshHeroPhase();
  }

  // The field reads one global phase for the unbound stars and the orbital rings: a node under survey wins over a
  // settled one, and a page where nothing has settled yet stays scattered.
  function refreshHeroPhase() {
    let settled = false;
    let next = SCATTER;
    for (let i = 0; i < nodes.length; i += 1) {
      if (nodes[i].state === BLUEPRINT) {
        next = BLUEPRINT;
        break;
      }
      if (nodes[i].state === MATERIAL) settled = true;
    }
    if (next !== BLUEPRINT && settled) next = MATERIAL;
    heroPhase = next;
    doc.body.setAttribute('data-stage', next);
    syncMarks();
  }

  function addNode(el) {
    let state = el.getAttribute('data-morph-state');
    if (!isStage(state)) state = started && !reduced ? SCATTER : MATERIAL;
    if (el.getAttribute('data-morph-state') !== state) el.setAttribute('data-morph-state', state);
    const node = { el, state, revealed: state === MATERIAL, points: [] };
    nodes.push(node);
    return node;
  }

  function syncNodes() {
    const found = doc.querySelectorAll('[data-morph-node]');
    // NodeList has no contains(): membership is taken from a Set of the current matches instead.
    const present = new Set();
    for (let i = 0; i < found.length; i += 1) present.add(found[i]);
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      if (!present.has(nodes[i].el)) nodes.splice(i, 1);
    }
    for (let i = 0; i < found.length; i += 1) {
      if (!nodes.some((node) => node.el === found[i])) addNode(found[i]);
    }
  }

  // Perimeter vertices of the bounding box, sampled coarsely so a wide card earns more stars than a narrow one.
  function perimeter(rect) {
    const points = [];
    const stepsX = Math.max(4, Math.floor(rect.width / 55));
    const stepsY = Math.max(3, Math.floor(rect.height / 55));
    for (let i = 0; i <= stepsX; i += 1) {
      const x = rect.left + (rect.width * i) / stepsX;
      points.push({ x, y: rect.top });
      points.push({ x, y: rect.bottom });
    }
    for (let j = 1; j < stepsY; j += 1) {
      const y = rect.top + (rect.height * j) / stepsY;
      points.push({ x: rect.left, y });
      points.push({ x: rect.right, y });
    }
    return points;
  }

  function computeTargets() {
    syncNodes();
    targets = [];
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      node.state = node.el.getAttribute('data-morph-state') || node.state;
      const rect = node.el.getBoundingClientRect();
      node.points = rect.width > 0 && rect.height > 0 ? perimeter(rect) : [];
      for (let p = 0; p < node.points.length; p += 1) {
        targets.push({ x: node.points[p].x, y: node.points[p].y, node });
      }
    }
    for (let i = 0; i < particles.length; i += 1) {
      const particle = particles[i];
      particle.target = particle.boundToDom && targets.length ? targets[i % targets.length] : null;
    }
  }

  function phaseOf(particle) {
    return particle.target ? particle.target.node.state : heroPhase;
  }

  /* ---------- stage control ---------- */

  function setStage(stage) {
    heroPhase = isStage(stage) ? stage : MATERIAL;
    doc.body.setAttribute('data-stage', heroPhase);
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      node.state = heroPhase;
      node.revealed = heroPhase === MATERIAL;
      // boot() already staged each node through addNode, so an unguarded write here would dirty every container twice.
      if (node.el.getAttribute('data-morph-state') !== heroPhase) node.el.setAttribute('data-morph-state', heroPhase);
    }
    syncMarks();
  }

  function runAutoChoreography() {
    cancelTimers();
    setStage(SCATTER);
    later(() => setStage(BLUEPRINT), 950);
    later(() => setStage(MATERIAL), 2350);
  }

  // scatter -> blueprint -> material for one container, holding the survey stage long enough to read.
  function choreograph(node, delay) {
    if (node.revealed) return;
    node.revealed = true;
    if (reduced) {
      stageNode(node, MATERIAL);
      return;
    }
    later(() => {
      stageNode(node, BLUEPRINT);
      later(() => stageNode(node, MATERIAL), 1400);
    }, delay);
  }

  function forceMaterial() {
    setStage(MATERIAL);
  }

  // Safety net: anything a visitor can see right now must be settled, however the reveal got there.
  function settleVisible() {
    let changed = false;
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      const rect = node.el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (rect.top >= height || rect.bottom <= 0) continue;
      if (node.state !== MATERIAL) {
        stageNode(node, MATERIAL);
        changed = true;
      }
      node.revealed = true;
    }
    if (changed) refreshHeroPhase();
  }

  /* ---------- drawing ---------- */

  function drawRings(t) {
    if (isNotice) {
      drawPlateGuides(t);
      return;
    }
    let fade = 1;
    const landing = doc.querySelector('.landing');
    if (landing) {
      const rect = landing.getBoundingClientRect();
      fade = clamp((rect.bottom + height * 0.25) / Math.max(rect.height + height * 0.25, 1), 0, 1);
    }
    const alpha = RING_ALPHA[heroPhase] * fade;
    if (alpha <= 0.004) return;
    const cx = width * 0.5;
    const cy = Math.min(height * 0.46, 440);
    ctx.save();
    ctx.strokeStyle = 'rgba(' + GOLD + ', ' + alpha.toFixed(3) + ')';
    ctx.lineWidth = 0.75;
    for (let i = 0; i < RING_RADII.length; i += 1) {
      const radius = RING_RADII[i];
      ctx.beginPath();
      ctx.setLineDash(i === 1 ? [3, 6] : []);
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.stroke();
      const angle = (reduced ? 0.6 : t) * 0.00025 * (i % 2 === 0 ? 1 : -1) + i * 2.1;
      ctx.fillStyle = i === 0 ? 'rgba(' + GOLD + ', 0.75)' : 'rgba(' + SILVER + ', 0.55)';
      ctx.beginPath();
      ctx.arc(cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius, 2.1, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  /* The notice is the Star Plate: its three guides, graduation ticks and walking stars are anchored to the emblem
     itself, so the whole instrument turns around the mark, and the guide strength follows the same choreography
     phase the rest of the field uses. The published page keeps its viewport-centred rings exactly as they were. */
  function drawPlateGuides(t) {
    const emblem = doc.querySelector('.landing__logo');
    let cx = width * 0.5;
    let cy = Math.min(height * 0.3, 300);
    let base = 128;
    if (emblem) {
      const box = emblem.getBoundingClientRect();
      if (box.width > 0) {
        if (box.bottom < -60 || box.top > height + 60) return;
        cx = box.left + box.width / 2;
        cy = box.top + box.height / 2;
        base = Math.max(box.width, box.height) / 2;
      }
    }
    const gain = RING_ALPHA[heroPhase] / RING_ALPHA.material;
    const radii = [base * 1.5, base * 2.1, base * 2.75];
    const alphas = [0.16, 0.11, 0.08];
    ctx.save();
    ctx.lineWidth = 0.75;
    for (let i = 0; i < radii.length; i += 1) {
      ctx.strokeStyle = 'rgba(' + GOLD + ', ' + (alphas[i] * gain).toFixed(3) + ')';
      ctx.beginPath();
      ctx.setLineDash(i === 1 ? [3, 6] : i === 2 ? [1, 7] : []);
      ctx.arc(cx, cy, radii[i], 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    const ticks = 0.15 * gain;
    if (ticks > 0.012) {
      ctx.strokeStyle = 'rgba(' + GOLD + ', ' + ticks.toFixed(3) + ')';
      const radius = radii[1];
      for (let d = 0; d < 60; d += 1) {
        const reach = d % 15 === 0 ? 9 : 4;
        const angle = (d / 60) * Math.PI * 2 - Math.PI / 2;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(angle) * (radius - reach), cy + Math.sin(angle) * (radius - reach));
        ctx.lineTo(cx + Math.cos(angle) * (radius + reach), cy + Math.sin(angle) * (radius + reach));
        ctx.stroke();
      }
    }
    for (let i = 0; i < radii.length; i += 1) {
      const angle = (reduced ? 0.6 : t) * 0.00025 * (i % 2 === 0 ? 1 : -1) + i * 2.1;
      ctx.fillStyle = i === 0 ? 'rgba(' + GOLD + ', 0.75)' : 'rgba(' + SILVER + ', 0.55)';
      ctx.beginPath();
      ctx.arc(cx + Math.cos(angle) * radii[i], cy + Math.sin(angle) * radii[i], 2.1, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  /* Nearby stars are joined by a hairline. A uniform grid whose cell is the widest link distance cuts this to the
     half-neighbourhood of each particle instead of the 240x240 sweep a naive pass over the field would cost. */
  function drawLinks() {
    const grid = new Map();
    for (let i = 0; i < particles.length; i += 1) {
      const particle = particles[i];
      const key = Math.floor(particle.x / CELL) + ':' + Math.floor(particle.y / CELL);
      const bucket = grid.get(key);
      if (bucket) bucket.push(i);
      else grid.set(key, [i]);
    }
    ctx.lineWidth = 0.65;
    ctx.setLineDash([]);
    grid.forEach((bucket, key) => {
      const cut = key.indexOf(':');
      const gx = Number(key.slice(0, cut));
      const gy = Number(key.slice(cut + 1));
      for (let ox = 0; ox <= 1; ox += 1) {
        for (let oy = ox === 0 ? 0 : -1; oy <= 1; oy += 1) {
          const self = ox === 0 && oy === 0;
          const other = self ? bucket : grid.get(gx + ox + ':' + (gy + oy));
          if (!other) continue;
          for (let a = 0; a < bucket.length; a += 1) {
            const p = particles[bucket[a]];
            const phaseP = phaseOf(p);
            for (let b = self ? a + 1 : 0; b < other.length; b += 1) {
              const q = particles[other[b]];
              const phaseQ = phaseOf(q);
              const dx = p.x - q.x;
              const dy = p.y - q.y;
              const squared = dx * dx + dy * dy;
              const limit = Math.min(LINK_DIST[phaseP], LINK_DIST[phaseQ]);
              if (squared >= limit * limit) continue;
              const alpha = (1 - Math.sqrt(squared) / limit) * Math.min(LINK_ALPHA[phaseP], LINK_ALPHA[phaseQ]);
              ctx.strokeStyle = 'rgba(' + (p.isGold || q.isGold ? GOLD : SILVER) + ', '
                + (p.isGold || q.isGold ? alpha : alpha * 0.7).toFixed(3) + ')';
              ctx.beginPath();
              ctx.moveTo(p.x, p.y);
              ctx.lineTo(q.x, q.y);
              ctx.stroke();
            }
          }
        }
      }
    });
  }

  function drawDots(t) {
    for (let i = 0; i < particles.length; i += 1) {
      const particle = particles[i];
      const twinkle = reduced ? 0.85 : 0.65 + 0.35 * Math.sin(t * 0.003 + particle.phase);
      ctx.fillStyle = 'rgba(' + (particle.isGold ? GOLD : SILVER) + ', '
        + (particle.isGold ? twinkle : twinkle * 0.85).toFixed(3) + ')';
      ctx.beginPath();
      ctx.arc(particle.x, particle.y, particle.r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function update(t) {
    for (let i = 0; i < particles.length; i += 1) {
      const particle = particles[i];
      const phase = phaseOf(particle);
      if (particle.target && (phase === BLUEPRINT || phase === MATERIAL)) {
        const ease = EASE[phase];
        const amp = JITTER[phase];
        particle.x += (particle.target.x + Math.sin(t * 0.0015 + particle.phase) * amp - particle.x) * ease;
        particle.y += (particle.target.y + Math.cos(t * 0.0015 + particle.phase) * amp - particle.y) * ease;
      } else {
        particle.x += particle.vx;
        particle.y += particle.vy;
        if (particle.x < 0) particle.x = width;
        if (particle.x > width) particle.x = 0;
        if (particle.y < 0) particle.y = height;
        if (particle.y > height) particle.y = 0;
      }
      const dx = particle.x - mouse.x;
      const dy = particle.y - mouse.y;
      const fromMouse = Math.hypot(dx, dy);
      if (fromMouse < 110) {
        const force = (110 - fromMouse) / 110;
        particle.x += (dx / (fromMouse || 1)) * force * 1.4;
        particle.y += (dy / (fromMouse || 1)) * force * 1.4;
      }
    }
  }

  // Reduced motion parks every bound star on its vertex, so the still frame carries the same structure as the animation.
  function snapToTargets() {
    for (let i = 0; i < particles.length; i += 1) {
      const particle = particles[i];
      if (particle.target) {
        particle.x = particle.target.x;
        particle.y = particle.target.y;
      } else {
        particle.x = clamp(particle.x, 0, width);
        particle.y = clamp(particle.y, 0, height);
      }
    }
  }

  function render(t) {
    ctx.clearRect(0, 0, width, height);
    drawRings(t);
    drawLinks();
    drawDots(t);
  }

  function frame(t) {
    update(t);
    render(t);
    raf = requestAnimationFrame(frame);
  }

  function start() {
    if (reduced || raf || typeof requestAnimationFrame !== 'function') return;
    raf = requestAnimationFrame(frame);
  }

  function stop() {
    if (!raf) return;
    cancelAnimationFrame(raf);
    raf = 0;
  }

  function stillFrame() {
    computeTargets();
    snapToTargets();
    render(typeof performance === 'object' && performance.now ? performance.now() : 0);
  }

  /* ---------- viewport ---------- */

  function resize() {
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    // The canvas is fixed at inset 0, so on a desktop viewport with a classic scrollbar its box is narrower than
    // window.innerWidth. Sizing from the box keeps the backing store and the painted area in the same proportion,
    // which is what stops the field from stretching sideways by the width of the scrollbar.
    const box = canvas.getBoundingClientRect();
    width = Math.max(1, Math.round(box.width || window.innerWidth));
    height = Math.max(1, Math.round(box.height || window.innerHeight));
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    for (let i = 0; i < particles.length; i += 1) {
      const particle = particles[i];
      if (!particle.placed || particle.x > width || particle.y > height) {
        particle.x = Math.random() * width;
        particle.y = Math.random() * height;
        particle.placed = true;
      }
    }
    if (reduced) stillFrame();
    else computeTargets();
  }

  function queueRecompute() {
    if (queued || typeof requestAnimationFrame !== 'function') return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      computeTargets();
    });
  }

  /* ---------- reveal ---------- */

  /* The published page reveals one container at a time. IntersectionObserver does that when the browser has it; the
     same walk is done eagerly when it does not. A MutationObserver covers the cards site.js renders after the catalog
     fetch, so a container that did not exist at boot still gets its own sequence instead of staying invisible. */
  function installReveal() {
    const io = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => {
        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i];
          if (!entry.isIntersecting || entry.intersectionRatio < REVEAL_AT) continue;
          const node = nodes.find((item) => item.el === entry.target);
          if (!node || node.revealed) continue;
          io.unobserve(node.el);
          choreograph(node, 120);
        }
      }, { threshold: [0, REVEAL_AT, 0.5] })
      : null;

    function watchAll() {
      syncNodes();
      for (let i = 0; i < nodes.length; i += 1) {
        const node = nodes[i];
        if (node.revealed) continue;
        if (io) io.observe(node.el);
        else choreograph(node, 90);
      }
      computeTargets();
    }

    watchAll();

    if (typeof MutationObserver === 'function') {
      const host = doc.getElementById('product-grid') || doc.body;
      let pending = false;
      new MutationObserver(() => {
        if (pending) return;
        pending = true;
        const run = () => {
          pending = false;
          watchAll();
        };
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
        else setTimeout(run, 32);
      }).observe(host, { childList: true, subtree: true });
    }

    // Containers already on screen never announce an intersection change, so they are walked in by hand.
    later(() => {
      for (let i = 0; i < nodes.length; i += 1) {
        const rect = nodes[i].el.getBoundingClientRect();
        if (rect.width > 0 && rect.top < height && rect.bottom > 0) choreograph(nodes[i], 0);
      }
    }, 260);
  }

  function replayChoreography() {
    cancelTimers();
    for (let i = 0; i < nodes.length; i += 1) {
      nodes[i].revealed = false;
      nodes[i].state = SCATTER;
      nodes[i].el.setAttribute('data-morph-state', SCATTER);
    }
    if (isNotice) runAutoChoreography();
    else installReveal();
  }

  /* ---------- the brand mark ---------- */

  /* One class on the <svg>, and each circle tagged once with the band its distance to the emblem centre puts it in.
     The wave is CSS after that, so a strict style-src CSP is satisfied and reduced motion can cancel it without
     touching thousands of inline styles. */
  function initLogoRipple() {
    const svg = doc.querySelector('.landing__logo');
    const trigger = doc.getElementById('logo-trigger') || svg;
    if (!svg || !trigger || typeof svg.querySelectorAll !== 'function') return;
    let tagged = false;
    trigger.addEventListener('click', () => {
      if (reduced) return;
      if (!tagged) {
        const circles = svg.querySelectorAll('circle');
        for (let i = 0; i < circles.length; i += 1) {
          const dot = circles[i];
          const cx = parseFloat(dot.getAttribute('cx')) || 0;
          const cy = parseFloat(dot.getAttribute('cy')) || 0;
          dot.setAttribute('data-ripple', String(clamp(Math.floor(Math.hypot(cx - EMBLEM_X, cy - EMBLEM_Y) / RIPPLE_BAND), 0, 7)));
        }
        tagged = true;
      }
      svg.classList.add('is-rippling');
      later(() => svg.classList.remove('is-rippling'), 1200);
    });
  }

  /* ---------- choreography inspector, only with ?debug=1 ---------- */

  function syncMarks() {
    const buttons = doc.querySelectorAll('[data-set-stage]');
    for (let i = 0; i < buttons.length; i += 1) {
      buttons[i].classList.toggle('is-active', buttons[i].getAttribute('data-set-stage') === heroPhase);
    }
  }

  function initDebugDock() {
    let params = null;
    try {
      params = new URLSearchParams(window.location.search);
    } catch (err) {
      return;
    }
    if (params.get('debug') !== '1') return;
    doc.documentElement.classList.add('is-morph-debug');
    const dock = doc.createElement('aside');
    dock.className = 'morph-dock';
    dock.setAttribute('aria-label', 'Constellation choreography inspector');
    [SCATTER, BLUEPRINT, MATERIAL].forEach((stage) => {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'morph-dock__btn';
      button.textContent = stage.charAt(0).toUpperCase() + stage.slice(1);
      button.setAttribute('data-set-stage', stage);
      button.addEventListener('click', () => {
        cancelTimers();
        setStage(stage);
      });
      dock.appendChild(button);
    });
    const sep = doc.createElement('span');
    sep.className = 'morph-dock__sep';
    dock.appendChild(sep);
    const replay = doc.createElement('button');
    replay.type = 'button';
    replay.className = 'morph-dock__btn';
    replay.textContent = 'Replay';
    replay.addEventListener('click', replayChoreography);
    dock.appendChild(replay);
    doc.body.appendChild(dock);
    syncMarks();
  }

  /* ---------- boot ---------- */

  function boot() {
    started = true;
    resize();
    syncNodes();
    initLogoRipple();
    initDebugDock();

    window.addEventListener('mousemove', (event) => {
      mouse.x = event.clientX;
      mouse.y = event.clientY;
    }, { passive: true });
    window.addEventListener('resize', resize, { passive: true });
    window.addEventListener('scroll', queueRecompute, { passive: true });
    doc.addEventListener('visibilitychange', () => {
      if (doc.hidden) stop();
      else start();
    });
    if (motion && typeof motion.addEventListener === 'function') {
      motion.addEventListener('change', (event) => {
        reduced = event.matches;
        if (reduced) {
          stop();
          forceMaterial();
          stillFrame();
        } else {
          start();
        }
      });
    }
    window.addEventListener('load', () => {
      if (reduced) stillFrame();
      else computeTargets();
    }, { once: true });

    if (reduced) {
      forceMaterial();
      stillFrame();
    } else {
      start();
      setStage(SCATTER);
      if (isNotice) runAutoChoreography();
      else installReveal();
      later(settleVisible, SETTLE_MS);
    }

    window.ZarbangConstellation = {
      stage: () => heroPhase,
      setStage: (stage) => {
        cancelTimers();
        setStage(stage);
      },
      replay: replayChoreography,
      settle: settleVisible,
      nodes: () => nodes.map((node) => ({
        key: node.el.getAttribute('data-morph-node') || '',
        state: node.el.getAttribute('data-morph-state') || 'unstaged'
      })),
      particleCount: particles.length,
      targetCount: targets.length,
      reduced: () => reduced
    };
  }

  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
