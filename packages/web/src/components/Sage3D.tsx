import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { Orb, type OrbState } from './Orb.js';

/**
 * Sage, as a holographic woman.
 *
 * A head-and-shoulders figure drawn entirely in points of light — hair,
 * face, neck and shoulders sampled from simple shapes — on a dark stage. The
 * owner asked for a woman; the original Sage brief asks that she never look
 * or read as a real person. A figure made of light is both: unmistakably her,
 * unmistakably not a photograph of anybody. Orb.tsx is still the fallback
 * wherever WebGL is not available.
 *
 * What she is doing is carried by how the light moves:
 *
 *   idle       breathing, a slow turn of the head
 *   listening  brighter, head tilted toward you — the owner is typing or talking
 *   thinking   the light shimmers and drifts, eyes lift
 *   speaking   the lips move and rings rise beneath her
 *
 * Built procedurally, so there is no model file to license or download.
 * With prefers-reduced-motion one still frame is drawn and nothing loops.
 */

type Part = 'skin' | 'hair' | 'eye' | 'lip' | 'body';

interface Cloud {
  positions: Float32Array;
  parts: Part[];
}

/** A point on an ellipsoid's surface, uniformly spread. */
function onEllipsoid(rx: number, ry: number, rz: number): [number, number, number] {
  const u = Math.random() * 2 - 1;
  const t = Math.random() * Math.PI * 2;
  const s = Math.sqrt(1 - u * u);
  return [s * Math.cos(t) * rx, u * ry, s * Math.sin(t) * rz];
}

function buildFigure(): Cloud {
  const pts: number[] = [];
  const parts: Part[] = [];
  const add = (x: number, y: number, z: number, part: Part) => {
    pts.push(x, y, z);
    parts.push(part);
  };

  // Face and head: an ellipsoid, a little narrower at the chin.
  for (let i = 0; i < 2600; i++) {
    let [x, y, z] = onEllipsoid(0.33, 0.44, 0.37);
    if (y < -0.1) {
      const taper = Math.min(1, (-0.1 - y) / 0.34);
      x *= 1 - taper * 0.35;
      z *= 1 - taper * 0.15;
    }
    // A nose: a soft ridge down the middle of the face.
    if (z > 0.25 && Math.abs(x) < 0.05 && y > -0.12 && y < 0.1) z += 0.05 * (1 - Math.abs(x) / 0.05);
    // Only the front and sides are skin; the top and back are under the hair.
    if (z < -0.05 && y > -0.2) continue;
    if (y > 0.3) continue;
    add(x, y + 0.55, z, 'skin');
  }

  // Eyes: two small bright almonds.
  for (const side of [-1, 1]) {
    for (let i = 0; i < 70; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(Math.random());
      // An almond: wide, curved on top, flatter below.
      const ex = Math.cos(a) * 0.058 * r;
      const ey = Math.sin(a) * (Math.sin(a) > 0 ? 0.03 : 0.016) * r;
      add(side * 0.12 + ex, 0.6 + ey + ex * side * 0.12, 0.335, 'eye');
    }
  }

  // Lips: an upper and a lower arc. The lower one moves when she speaks.
  for (let i = 0; i < 90; i++) {
    const t = Math.random() * 2 - 1;
    const lower = i % 2 === 0;
    add(t * 0.08, 0.4 + (lower ? -0.016 : 0.01) + t * t * 0.018, 0.35 - t * t * 0.03, 'lip');
  }

  // Hair: a shell over the top and back of the head…
  for (let i = 0; i < 2600; i++) {
    const [x, y, z] = onEllipsoid(0.38, 0.49, 0.42);
    if (z > 0.2 && y < 0.25) continue; // leave the face open
    add(x, y + 0.58, z - 0.02, 'hair');
  }
  // …falling past the shoulders at the sides, framing the face…
  for (let i = 0; i < 2200; i++) {
    const side = Math.random() < 0.5 ? -1 : 1;
    const y = 0.55 - Math.random() * 0.95;
    const fall = (0.55 - y) / 0.95;
    const x = side * (0.3 + fall * 0.18 + Math.random() * 0.1);
    const z = -0.05 - Math.random() * 0.25 + (1 - fall) * 0.12;
    add(x, y, z, 'hair');
  }
  // …and down her back.
  for (let i = 0; i < 1200; i++) {
    const y = 0.5 - Math.random() * 0.9;
    const x = (Math.random() * 2 - 1) * (0.34 + (0.5 - y) * 0.15);
    add(x, y, -0.32 - Math.random() * 0.06, 'hair');
  }

  // Neck.
  for (let i = 0; i < 300; i++) {
    const a = Math.random() * Math.PI * 2;
    add(Math.cos(a) * 0.1, -0.05 + Math.random() * 0.25, Math.sin(a) * 0.1, 'skin');
  }

  // Shoulders and the top of the chest, cut off below.
  for (let i = 0; i < 3000; i++) {
    const [x, y, z] = onEllipsoid(0.82, 0.34, 0.3);
    const yy = y - 0.3;
    if (yy < -0.62) continue;
    if (yy > -0.08 && Math.abs(x) < 0.16) continue;
    add(x, yy, z, 'body');
  }

  return { positions: new Float32Array(pts), parts };
}

const COLORS: Record<Part, THREE.Color> = {
  skin: new THREE.Color('#9fe3c4'),
  hair: new THREE.Color('#4fb392'),
  eye: new THREE.Color('#eafff6'),
  lip: new THREE.Color('#ffd1c7'),
  body: new THREE.Color('#6cc7a5'),
};

const VERTEX = /* glsl */ `
attribute vec3 color; attribute float kind; attribute float seed;
uniform float uTime; uniform float uShimmer; uniform float uMouth; uniform float uSize; uniform float uLift;
varying vec3 vColor; varying float vAlpha;
void main(){
  vec3 p = position;
  // Shimmer: each point drifts a little on its own phase.
  p += vec3(sin(uTime * 1.7 + seed * 6.28), cos(uTime * 1.3 + seed * 12.0), sin(uTime * 1.1 + seed * 3.0)) * 0.012 * uShimmer;
  // The lower lip opens when she speaks.
  if (kind > 3.5 && kind < 4.5 && p.y < 0.4) p.y -= uMouth * 0.035;
  // Eyes lift a touch while she thinks.
  if (kind > 2.5 && kind < 3.5) p.y += uLift * 0.01;
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;
  float twinkle = 0.75 + 0.25 * sin(uTime * 2.0 + seed * 40.0);
  gl_PointSize = uSize * (kind > 2.5 && kind < 4.5 ? 1.5 : 1.0) * (1.0 / -mv.z) * twinkle;
  vColor = color;
  vAlpha = twinkle;
}`;

const FRAGMENT = /* glsl */ `
uniform float uGlow;
varying vec3 vColor; varying float vAlpha;
void main(){
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  float a = smoothstep(0.5, 0.0, d);
  gl_FragColor = vec4(vColor * (1.0 + uGlow * 0.6), a * vAlpha);
}`;

type Target = { glow: number; shimmer: number; turn: number; tilt: number; ring: number; lift: number };

const TARGETS: Record<OrbState, Target> = {
  idle: { glow: 0.35, shimmer: 0.4, turn: 0.18, tilt: 0, ring: 0, lift: 0 },
  listening: { glow: 0.8, shimmer: 0.5, turn: 0.08, tilt: 0.08, ring: 0.35, lift: 0 },
  thinking: { glow: 0.55, shimmer: 1.6, turn: 0.25, tilt: -0.04, ring: 0, lift: 1 },
  speaking: { glow: 0.95, shimmer: 0.6, turn: 0.1, tilt: 0.02, ring: 1, lift: 0 },
};

function webglAvailable(): boolean {
  try {
    const c = document.createElement('canvas');
    return Boolean(c.getContext('webgl2') || c.getContext('webgl'));
  } catch {
    return false;
  }
}

export function Sage3D({ state = 'idle', size = 260 }: { state?: OrbState; size?: number }) {
  const mount = useRef<HTMLDivElement>(null);
  const stateRef = useRef<OrbState>(state);
  const [fallback, setFallback] = useState(false);
  stateRef.current = state;

  useEffect(() => {
    const el = mount.current;
    if (!el) return;
    if (!webglAvailable()) {
      setFallback(true);
      return;
    }
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' });
    } catch {
      setFallback(true);
      return;
    }
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(dpr);
    renderer.setSize(size, size);
    renderer.setClearColor(0x000000, 0);
    el.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 20);
    camera.position.set(0, 0.3, 3.15);
    camera.lookAt(0, 0.25, 0);

    // The figure.
    const cloud = buildFigure();
    const n = cloud.parts.length;
    const colors = new Float32Array(n * 3);
    const kinds = new Float32Array(n);
    const seeds = new Float32Array(n);
    const kindIndex: Record<Part, number> = { skin: 1, hair: 2, eye: 3, lip: 4, body: 5 };
    cloud.parts.forEach((part, i) => {
      const c = COLORS[part];
      colors[i * 3] = c.r;
      colors[i * 3 + 1] = c.g;
      colors[i * 3 + 2] = c.b;
      kinds[i] = kindIndex[part];
      seeds[i] = Math.random();
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(cloud.positions, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.setAttribute('kind', new THREE.BufferAttribute(kinds, 1));
    geo.setAttribute('seed', new THREE.BufferAttribute(seeds, 1));

    const uniforms = {
      uTime: { value: 0 },
      uShimmer: { value: TARGETS.idle.shimmer },
      uMouth: { value: 0 },
      uSize: { value: 7.5 * dpr * (size / 260) },
      uGlow: { value: TARGETS.idle.glow },
      uLift: { value: 0 },
    };
    const figure = new THREE.Points(
      geo,
      new THREE.ShaderMaterial({
        uniforms,
        vertexShader: VERTEX,
        fragmentShader: FRAGMENT,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    figure.position.y = -0.05;
    scene.add(figure);

    // Rings beneath her that rise while she speaks or listens.
    const rings: THREE.Mesh[] = [];
    for (let i = 0; i < 3; i++) {
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.62, 0.64, 96),
        new THREE.MeshBasicMaterial({ color: '#8fe0bd', transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending }),
      );
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = -0.72;
      scene.add(ring);
      rings.push(ring);
    }

    const cur = { ...TARGETS.idle };
    const clock = new THREE.Clock();
    let frame = 0;

    const draw = () => {
      const dt = Math.min(clock.getDelta(), 0.05);
      const t = clock.elapsedTime;
      const target = TARGETS[stateRef.current];
      const k = 1 - Math.pow(0.03, dt);
      (Object.keys(cur) as (keyof Target)[]).forEach((key) => {
        cur[key] += (target[key] - cur[key]) * k;
      });
      uniforms.uTime.value = t;
      uniforms.uShimmer.value = cur.shimmer;
      uniforms.uGlow.value = cur.glow;
      uniforms.uLift.value = cur.lift;
      const talking = stateRef.current === 'speaking';
      const mouth = talking ? Math.abs(Math.sin(t * 9)) * (0.6 + 0.4 * Math.sin(t * 2.3)) : 0;
      uniforms.uMouth.value += (mouth - uniforms.uMouth.value) * 0.35;

      // Breathing and a slow turn of the head.
      figure.rotation.y = Math.sin(t * 0.35) * cur.turn;
      figure.rotation.z = cur.tilt;
      figure.position.y = -0.05 + Math.sin(t * 1.1) * 0.012;

      rings.forEach((ring, i) => {
        const phase = (t * 0.45 + i / 3) % 1;
        ring.scale.setScalar(0.8 + phase * 0.9);
        (ring.material as THREE.MeshBasicMaterial).opacity = (1 - phase) * 0.5 * cur.ring;
      });

      renderer.render(scene, camera);
      if (!reduced) frame = requestAnimationFrame(draw);
    };
    draw();

    return () => {
      cancelAnimationFrame(frame);
      geo.dispose();
      (figure.material as THREE.Material).dispose();
      rings.forEach((r) => {
        r.geometry.dispose();
        (r.material as THREE.Material).dispose();
      });
      renderer.dispose();
      renderer.domElement.remove();
    };
  }, [size]);

  if (fallback) return <Orb state={state} />;
  return (
    <div
      ref={mount}
      className={`sage3d sage-stage ${state}`}
      style={{ width: size, height: size }}
      role="img"
      aria-label={`Sage, shown as a figure of light, is ${state === 'idle' ? 'ready' : state}`}
    />
  );
}
