// "Dr Kas" spelled in iridescent atoms: pearl on the dark theme, ink on the light one, so the word
// reads clearly on either. The atoms tilt with the pointer and scatter as the page scrolls. Capitals stay legible at this atom spacing, where the
// small counters of a lowercase a and s fill in. On a tall, narrow screen the words stack.
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const FONT = '800 250px Unbounded, "Arial Black", sans-serif';
const PX_PER_UNIT = 100; // raster pixels per world unit
const GRID = 13; // raster pixels between atoms

// Rasterises the text and returns one jittered point per filled grid cell, centred on the origin.
function rasterise(lines) {
  const probe = document.createElement('canvas').getContext('2d');
  probe.font = FONT;
  const lineHeight = 250;
  const width = Math.ceil(Math.max(...lines.map((line) => probe.measureText(line).width)) + 80);
  const height = lineHeight * lines.length + 80;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  g.font = FONT;
  g.fillStyle = '#000';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  lines.forEach((line, i) => g.fillText(line, width / 2, 40 + lineHeight * (i + 0.5)));
  const alpha = g.getImageData(0, 0, width, height).data;
  const points = [];
  for (let y = 0; y < height; y += GRID) {
    for (let x = 0; x < width; x += GRID) {
      if (alpha[(y * width + x) * 4 + 3] <= 140) continue;
      points.push([x + (Math.random() - 0.5) * 4, y + (Math.random() - 0.5) * 4]);
    }
  }
  // Centre on the inked area rather than the canvas, since glyphs sit unevenly in their boxes.
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  return {
    points: points.map(([x, y]) => [(x - cx) / PX_PER_UNIT, -(y - cy) / PX_PER_UNIT]),
    halfWidth: (Math.max(...xs) - Math.min(...xs)) / 2 / PX_PER_UNIT,
    halfHeight: (Math.max(...ys) - Math.min(...ys)) / 2 / PX_PER_UNIT,
  };
}

const fontReady = () => Promise.race([
  document.fonts.load(FONT.replace('250px', '200px')).catch(() => {}),
  new Promise((resolve) => setTimeout(resolve, 2500)),
]);

export async function mountHero(hero) {
  const canvas = hero.querySelector('canvas');
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  } catch (err) {
    hero.classList.add('no-webgl');
    return;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 200);
  const key = new THREE.DirectionalLight(0xffffff, 1.6);
  key.position.set(3, 4, 6);
  scene.add(key);

  await fontReady();

  const geometry = new THREE.SphereGeometry(1, 28, 18);
  const material = new THREE.MeshPhysicalMaterial({
    color: 0xfffbf2,
    roughness: 0.16,
    metalness: 0.05,
    clearcoat: 1,
    clearcoatRoughness: 0.06,
    iridescence: 1,
    iridescenceIOR: 1.5,
    iridescenceThicknessRange: [180, 620],
    sheen: 0.6,
    sheenColor: new THREE.Color(0xfff0f5),
  });
  const accents = [0x13968d, 0xe2525c, 0xf4c430].map((c) => new THREE.Color(c));
  // Instance colours multiply the pearl material: white leaves it pearl, ink makes it near-black.
  const pearl = new THREE.Color(0xffffff);
  const ink = new THREE.Color(0x1d2925);
  const darkScheme = window.matchMedia('(prefers-color-scheme: dark)');
  const isDark = () => {
    const forced = document.documentElement.dataset.theme;
    return forced ? forced === 'dark' : darkScheme.matches;
  };

  let mesh = null;
  let word = null;
  let layout = '';
  let base = [];
  let scatter = [];
  let radius = [];
  let phase = [];
  let accent = [];
  const build = (lines) => {
    if (mesh) {
      scene.remove(mesh);
      mesh.dispose();
    }
    word = rasterise(lines);
    mesh = new THREE.InstancedMesh(geometry, material, word.points.length);
    base = [];
    scatter = [];
    radius = [];
    phase = [];
    accent = [];
    word.points.forEach(([x, y], i) => {
      base.push(new THREE.Vector3(x, y, (Math.random() - 0.5) * 0.18));
      const dir = new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize();
      scatter.push(dir.multiplyScalar(2.5 + Math.random() * 5));
      radius.push(0.05 + Math.random() * 0.035);
      phase.push(Math.random() * Math.PI * 2);
      accent.push(Math.random() < 0.07);
    });
    paint();
    scene.add(mesh);
  };
  const paint = () => {
    const body = isDark() ? pearl : ink;
    material.sheen = isDark() ? 0.6 : 0.15;
    accent.forEach((on, i) => mesh.setColorAt(i, on ? accents[i % 3] : body));
    mesh.instanceColor.needsUpdate = true;
  };
  darkScheme.addEventListener('change', () => { if (mesh) paint(); });

  // Fit the word, with a margin, to the hero at any aspect ratio, and lift it clear of the text
  // block at the bottom of the hero. When the words stack (phones), fit them into the gap between
  // the stickers at the top and the text block, so the letters never run under the name.
  const info = hero.querySelector('.hero-info');
  const topStickers = [...hero.querySelectorAll('.sticker.s1, .sticker.s4')];
  const resize = () => {
    const { width, height } = hero.getBoundingClientRect();
    if (!width || !height) return;
    const next = width / height < 0.8 ? 'stacked' : 'line';
    if (next !== layout) {
      layout = next;
      build(layout === 'stacked' ? ['DR', 'KAS'] : ['DR KAS']);
    }
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    const tanHalf = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const stacked = layout === 'stacked';
    const fitWidth = (word.halfWidth + (stacked ? 0.55 : 1.3)) / (tanHalf * camera.aspect);
    const fitHeight = (word.halfHeight + (stacked ? 1.2 : 1.4)) / tanHalf;
    if (stacked && info) {
      const box = hero.getBoundingClientRect();
      const top = Math.max(64, ...topStickers.map((el) => el.offsetTop + el.offsetHeight)) + 10;
      const bottom = info.getBoundingClientRect().top - box.top - 18;
      const gap = Math.max(120, bottom - top);
      const fitGap = ((word.halfHeight + 0.12) * height) / (gap * tanHalf);
      const distance = Math.max(fitWidth, fitGap, 7);
      const unitsPerPixel = (2 * distance * tanHalf) / height;
      camera.position.set(0, ((top + bottom) / 2 - height / 2) * unitsPerPixel, distance);
    } else {
      const distance = Math.max(fitWidth, fitHeight, stacked ? 7 : 10.5);
      camera.position.set(0, -0.12 * distance * tanHalf, distance);
    }
    camera.updateProjectionMatrix();
  };
  resize();
  new ResizeObserver(resize).observe(hero);

  const pointer = { x: 0, y: 0, tx: 0, ty: 0 };
  hero.addEventListener('pointermove', (event) => {
    if (reducedMotion.matches || event.pointerType === 'touch') return;
    pointer.tx = event.clientX / window.innerWidth - 0.5;
    pointer.ty = event.clientY / window.innerHeight - 0.5;
    hero.style.setProperty('--pointer-x', pointer.tx);
    hero.style.setProperty('--pointer-y', pointer.ty);
  }, { passive: true });
  hero.addEventListener('pointerleave', () => {
    pointer.tx = pointer.ty = 0;
    hero.style.removeProperty('--pointer-x');
    hero.style.removeProperty('--pointer-y');
  }, { passive: true });

  let visible = true;
  new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; }).observe(hero);
  const matrix = new THREE.Matrix4();
  const position = new THREE.Vector3();
  const turn = new THREE.Quaternion();
  const size = new THREE.Vector3();
  let spread = 0;
  let lastFrame;
  const frame = (t) => {
    requestAnimationFrame(frame);
    if (!visible || document.hidden) return;
    const time = t / 1000;
    const reduce = reducedMotion.matches;
    const target = reduce ? 0 : THREE.MathUtils.clamp(window.scrollY / (window.innerHeight * 0.9), 0, 1);
    // Ease just the scatter, leaving native scrolling and restored scroll positions intact.
    spread = reduce || lastFrame === undefined ? target : THREE.MathUtils.damp(spread, target, 13, time - lastFrame);
    lastFrame = time;
    const ease = spread * spread * (3 - 2 * spread);
    pointer.x += (pointer.tx - pointer.x) * 0.05;
    pointer.y += (pointer.ty - pointer.y) * 0.05;
    mesh.rotation.y = reduce ? 0 : pointer.x * 0.5 + Math.sin(time * 0.3) * 0.08;
    mesh.rotation.x = reduce ? 0 : pointer.y * 0.3;
    const wobble = reduce ? 0 : 0.025;
    for (let i = 0; i < base.length; i++) {
      position.copy(base[i]).addScaledVector(scatter[i], ease);
      position.x += Math.sin(time * 2.1 + phase[i]) * wobble;
      position.y += Math.cos(time * 1.7 + phase[i]) * wobble;
      size.setScalar(radius[i] * (1 + ease * 0.6));
      matrix.compose(position, turn, size);
      mesh.setMatrixAt(i, matrix);
    }
    mesh.instanceMatrix.needsUpdate = true;
    renderer.render(scene, camera);
  };
  requestAnimationFrame(frame);
  hero.classList.add('is-ready');
}
