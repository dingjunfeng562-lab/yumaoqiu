import * as THREE from 'three';
import { arenaLights } from './arenaLights';
import { courtStates, fieldOfView, SPAN_X, SPAN_Z, type Arena, type CourtState, type DirectorCourt } from '@/lib/court-director';

type XYZ = [number, number, number];
type Surface = 'lines' | 'net' | 'banner' | 'wash' | 'mat' | 'shadow';
type Shape = Surface | 'crowd' | 'box' | 'ball' | 'rod' | 'hoop' | 'light';
const up = new THREE.Vector3(0, 1, 0);

// 对细线使用带多级纹理的平面，缩小到几十片场地时也能看清球场轮廓。
function surface(shape: Surface) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  const horizontal = shape !== 'banner' && shape !== 'net';
  canvas.height = horizontal ? 1024 : 64;
  const ctx = canvas.getContext('2d')!;
  if (shape === 'wash' || shape === 'mat' || shape === 'shadow') {
    ctx.scale(512, 1024);
    const g = ctx.createRadialGradient(0.5, 0.5, 0, 0.5, 0.5, shape === 'mat' ? 0.75 : 0.5);
    if (shape === 'wash') {
      g.addColorStop(0, '#4f9ded');
      g.addColorStop(0.66, '#2a549f');
      g.addColorStop(1, '#101e39');
    } else if (shape === 'mat') {
      g.addColorStop(0, '#fff');
      g.addColorStop(0.57, '#ecf6ff');
      g.addColorStop(1, '#96afc8');
    } else {
      g.addColorStop(0, '#020817b0');
      g.addColorStop(1, '#02081700');
    }
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 1, 1);
    if (shape === 'mat') {
      for (let i = 1; i < 8; i++) {
        ctx.fillStyle = '#1522370e';
        ctx.fillRect(i / 8, 0, 0.002, 1);
      }
      const shadow = ctx.createLinearGradient(0, 0.505, 0, 0.56);
      shadow.addColorStop(0, '#00132800');
      shadow.addColorStop(0.5, '#00132830');
      shadow.addColorStop(1, '#00132800');
      ctx.fillStyle = shadow;
      ctx.fillRect(0.055, 0.505, 0.89, 0.055);
    }
  } else if (shape === 'lines') {
    ctx.scale(512 / 7.42, 1024 / 14.86);
    ctx.translate(3.71, 7.43);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 0.085;
    ctx.strokeRect(-3.05, -6.7, 6.1, 13.4);
    for (const s of [-1, 1]) {
      ctx.moveTo(s * 2.59, -6.7);
      ctx.lineTo(s * 2.59, 6.7);
      ctx.moveTo(0, s * 1.98);
      ctx.lineTo(0, s * 6.7);
      for (const z of [1.98, 5.94]) {
        ctx.moveTo(-3.05, s * z);
        ctx.lineTo(3.05, s * z);
      }
    }
    ctx.stroke();
  } else if (shape === 'net') {
    ctx.fillStyle = '#07172e88';
    ctx.fillRect(0, 0, 512, 64);
    ctx.fillStyle = '#95c4d4c0';
    for (let i = 0; i < 512; i += 8) ctx.fillRect(i, 0, 1.2, 64);
    for (let i = 0; i < 64; i += 8) ctx.fillRect(0, i, 512, 1.2);
  } else {
    ctx.fillStyle = '#1035a8';
    ctx.fillRect(0, 0, 512, 64);
    ctx.fillStyle = '#d0f9ff';
    ctx.font = 'bold 39px "Microsoft YaHei", sans-serif';
    ctx.fillText('羽动云赛', 54, 46);
    ctx.font = 'italic bold 28px Arial';
    ctx.fillText('BADMINTON', 263, 43);
    ctx.fillStyle = '#d1ff52';
    ctx.fillRect(232, 14, 4, 36);
  }
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;
  const geometry = new THREE.PlaneGeometry();
  if (horizontal) geometry.rotateX(-Math.PI / 2);
  const transparent = shape === 'lines' || shape === 'net' || shape === 'shadow';
  const material = new THREE.MeshBasicMaterial({
    map, transparent, depthWrite: !transparent, side: THREE.DoubleSide,
  });
  return { geometry, material };
}

// 同一几何体共用网格和材质。上千把座椅、场线和球员按形状合批。
class Parts {
  private groups = new Map<Shape, { matrix: THREE.Matrix4; color: string }[]>();
  private object = new THREE.Object3D();

  add(shape: Shape, color: string, position: XYZ, size: XYZ, yaw = 0) {
    this.object.position.set(...position);
    this.object.scale.set(...size);
    this.object.rotation.set(0, yaw, 0);
    this.store(shape, color);
  }

  rod(from: XYZ, to: XYZ, radius: number, color: string) {
    const delta = new THREE.Vector3(...to).sub(new THREE.Vector3(...from));
    this.object.position.set(...from).addScaledVector(delta, 0.5);
    this.object.scale.set(radius, delta.length(), radius);
    this.object.quaternion.setFromUnitVectors(up, delta.normalize());
    this.store('rod', color);
  }

  private store(shape: Shape, color: string) {
    this.object.updateMatrix();
    if (!this.groups.has(shape)) this.groups.set(shape, []);
    this.groups.get(shape)!.push({ matrix: this.object.matrix.clone(), color });
  }

  create() {
    const group = new THREE.Group();
    for (const [shape, items] of this.groups) {
      const plane = shape === 'net' || shape === 'banner' || shape === 'lines'
        || shape === 'mat' || shape === 'shadow' || shape === 'wash' ? surface(shape) : null;
      const geometry = plane?.geometry ?? (shape === 'ball' ? new THREE.SphereGeometry(1, 10, 7)
        : shape === 'rod' ? new THREE.CylinderGeometry(1, 1, 1, 7)
        : shape === 'hoop' ? new THREE.TorusGeometry(1, 0.068, 4, 16)
        : shape === 'crowd' ? new THREE.IcosahedronGeometry(1, 0) : new THREE.BoxGeometry());
      const material = plane?.material ?? (shape === 'light' ? new THREE.MeshBasicMaterial() : new THREE.MeshLambertMaterial());
      const mesh = new THREE.InstancedMesh(geometry, material, items.length);
      const tint = new THREE.Color();
      items.forEach(({ matrix, color }, i) => {
        mesh.setMatrixAt(i, matrix);
        mesh.setColorAt(i, tint.set(color));
      });
      group.add(mesh);
    }
    return group;
  }
}

// 以直线和四分之一圆弧组成连续的看台，阶梯立面比踏面暗，台阶底部有接触阴影。
function seatingBowl(arena: Arena) {
  const { width, depth, rim, tiers } = arena;
  const vertices: number[] = [], colors: number[] = [], index: number[] = [];
  const curve = 4;
  const level = (offset: number, height: number, color: string) => {
    const r = curve + offset;
    const start = vertices.length / 3;
    const tint = new THREE.Color(color);
    for (let corner = 0; corner < 4; corner++) {
      for (let i = 0; i <= 16; i++) {
        const angle = (corner + i / 16) * Math.PI / 2;
        const x = (corner < 2 ? 1 : -1) * (width / 2 - curve);
        const z = (corner === 0 || corner === 3 ? -1 : 1) * (depth / 2 - curve);
        vertices.push(x + Math.sin(angle) * r, height, z - Math.cos(angle) * r);
        colors.push(tint.r, tint.g, tint.b);
      }
    }
    if (!start) return;
    const count = vertices.length / 3 - start;
    for (let i = 0; i < count; i++) {
      const a = start + i, b = start + (i + 1) % count;
      index.push(a - count, a, b, a - count, b, b - count);
    }
  };
  level(0, -0.16, '#050a14');
  level(0, 0.86, '#183562');
  level(0.04, 0.93, '#7cdbff');
  level(0.29, 0.93, '#2a5e96');
  level(0.65, 0.48, '#050912');
  for (let row = 0; row < tiers; row++) {
    const h = 0.84 + row * 0.51, d = 0.67 + row * 0.92;
    level(d, h, '#192741');
    level(d + 0.92, h, '#050914');
  }
  const wall = tiers * 0.51;
  level(rim - 1.5, wall + 0.36, '#080f1c');
  level(rim - 1.4, wall + 1.18, '#142956');
  level(rim - 1.35, wall + 1.23, '#6594fa');
  level(rim - 1.32, wall + 1.46, '#124dad');
  level(rim - 1.3, wall + 1.56, '#73b6ff');
  level(rim - 1.28, wall + 1.59, '#121f38');
  level(rim - 1.2, wall + 2.4, '#070b15');
  level(rim - 0.46, wall + 2.41, '#10325c');
  level(rim - 0.39, wall + 2.41, '#4de7ff');
  level(rim - 0.28, wall + 2.41, '#357cff');
  level(rim, wall + 2.41, '#102e53');
  level(rim + 0.1, wall + 2.24, '#0d1829');
  level(rim + 0.15, wall + 2.05, '#233d65');
  level(rim + 0.18, wall + 2, '#0d1422');
  level(rim + 0.22, 0.3, '#101d3c');
  level(rim + 0.25, 0.22, '#2066bf');
  level(rim + 0.27, 0.09, '#51d7ff');
  level(rim + 0.29, -0.15, '#0b3166');
  level(rim + 0.31, -1.4, '#04070e');
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(index);
  return new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide }));
}

function buildHall(arena: Arena) {
  const parts = new Parts();
  const { width, depth, tiers } = arena;
  parts.add('box', '#10203d', [0, -0.11, 0], [width, 0.22, depth]);

  // 看台和观众使用固定分布，窗口缩放或更新比分时不会随机闪动。
  const seat = (x: number, z: number, row: number, angle: number, id: number) => {
    const y = 0.84 + row * 0.51;
    const roll = Math.abs(Math.sin((id + 7) * 37.18 + row * 81.3) * 652.39) % 1;
    const color = row < 2 ? '#1d4272' : row % 4 ? '#16294c' : '#213865';
    const cos = Math.cos(angle), sin = Math.sin(angle);
    parts.add('box', color, [x - 0.2 * sin, y + 0.38, z - 0.2 * cos], [0.54, 0.53, 0.13], angle);
    if (roll < 0.2) {
      parts.add('box', color, [x, y + 0.2, z], [0.54, 0.14, 0.51], angle);
      return;
    }
    const shirt = roll < 0.48 ? '#202e46' : roll < 0.67 ? '#10203c' : roll < 0.83 ? '#243c70'
      : roll < 0.91 ? '#60303c' : roll < 0.98 ? '#52627c' : '#98b2d9';
    const lift = roll * 0.17;
    parts.add('crowd', shirt, [x, y + 0.54 + lift, z], [0.29, 0.44, 0.24], angle);
    parts.add('crowd', roll > 0.72 ? '#784f46' : '#2c2c3a', [x + sin * 0.07, y + 1 + lift, z + cos * 0.07], [0.18, 0.21, 0.18], angle);
    if (roll > 0.968) parts.add('light', '#cadeff', [x + sin * 0.32, y + 0.94, z + cos * 0.32], [0.11, 0.095, 0.04], angle);
  };

  for (let side = 0; side < 4; side++) {
    const a = side * Math.PI / 2, c = Math.cos(a), s = Math.sin(a);
    const half = (side % 2 ? width : depth) / 2;
    const length = (side % 2 ? depth : width) - 8;
    const point = (u: number, y: number, offset: number): XYZ =>
      [u * c - (half + offset) * s, y, -u * s - (half + offset) * c];
    const sections = Math.max(1, Math.round(length / 9));
    const span = length / sections;
    const seats = Math.max(1, Math.floor((span - 1.18) / 0.62));
    for (let part = 0; part < sections; part++) {
      const x = (part + 0.5) * span - length / 2;
      parts.add('banner', '#ffffff', point(x, 0.47, -0.04), [span - 0.06, 0.84, 1], a);
      for (let row = 0; row < tiers; row++) {
        const y = 0.84 + row * 0.51, d = 1.12 + row * 0.92;
        const aisle = x - span / 2;
        parts.add('box', '#293852', point(aisle, y + 0.04, d), [1.02, 0.08, 0.9], a);
        parts.add('box', '#324361', point(aisle, y + 0.16, d + 0.22), [1.02, 0.24, 0.43], a);
        parts.add('light', '#a9d9ff', point(aisle - 0.32, y + 0.28, d), [0.29, 0.06, 0.04], a);
        for (let i = 0; i < seats; i++) {
          const [px, , pz] = point(x + (i - (seats - 1) / 2) * 0.62, y, d);
          seat(px, pz, row, a, side * 29 + part * 35 + i);
        }
      }
    }
    // 圆角的座位逐排增加，朝向弧心。
    for (let row = 0; row < tiers; row++) {
      const radius = 5.12 + row * 0.92;
      const n = Math.floor(radius * Math.PI / 1.32);
      const [x, , z] = point(-length / 2, 0, -4);
      for (let i = 1; i < n; i++) {
        const yaw = a + (i / n) * Math.PI / 2;
        seat(x - radius * Math.sin(yaw), z - radius * Math.cos(yaw), row, yaw, 156 + i + side * 44);
      }
    }
  }
  const hall = parts.create();
  hall.add(seatingBowl(arena));
  return hall;
}

function buildLightRig(arena: Arena) {
  return arenaLights(arena).map(({ x, y, z, angle, span }) => {
    const parts = new Parts();
    parts.add('box', '#152137', [0, 0, 0], [span, 1.02, 0.6]);
    for (const side of [-1, 1]) {
      parts.add('box', '#303f5a', [side * span * 0.35, -1, -0.1], [0.13, 2, 0.17]);
      for (let i = -4; i <= 4; i++) {
        parts.add('light', '#e8f9ff', [i * span / 9.4, side * 0.22, 0.33], [span / 11.6, 0.36, 0.11]);
      }
    }
    const mesh = parts.create();
    mesh.position.set(x, y, z);
    mesh.rotation.y = angle;
    return mesh;
  });
}

function athlete(parts: Parts, x: number, z: number, sign: number) {
  const pos = (dx: number, y: number, dz = 0): XYZ => [x + sign * dx, y, z + sign * dz];
  const shirt = sign > 0 ? '#ff4234' : '#3ecbff';
  const skin = '#f6bb8d';
  parts.add('shadow', '#ffffff', pos(0, 0.064, 0), [1.58, 1, 1.08]);
  parts.add('shadow', '#ffffff', [x + 0.34, 0.065, z + 0.48], [0.85, 1, 1.9], 0.56);
  parts.add('rod', skin, pos(0, 1.48, 0.12), [0.091, 0.22, 0.091]);
  parts.add('ball', shirt, pos(0, 1.17, 0.05), [0.27, 0.4, 0.19]);
  parts.add('ball', '#152740', pos(0, 0.86), [0.24, 0.17, 0.18]);
  parts.add('ball', skin, pos(0, 1.62, 0.16), [0.17, 0.204, 0.18]);
  parts.add('ball', '#17263e', pos(0, 1.71, 0.11), [0.185, 0.15, 0.19]);
  for (const s of [-1, 1]) {
    const knee = pos(s * 0.24, 0.53, 0.15 + s * 0.17);
    const ankle = pos(s * 0.33, 0.17, s * 0.23);
    parts.rod(pos(s * 0.11, 0.87), knee, 0.11, '#1b3154');
    parts.rod(knee, ankle, 0.077, skin);
    parts.add('ball', '#fbf8ee', pos(s * 0.33, 0.13, s * 0.23 + 0.06), [0.115, 0.07, 0.18]);
    const elbow = pos(s * 0.38, 1.06, 0.12);
    parts.rod(pos(s * 0.16, 1.37, 0.09), elbow, 0.103, shirt);
    parts.rod(elbow, pos(s * 0.46, 1.26, 0.43), 0.065, skin);
  }
  parts.rod(pos(0.46, 1.26, 0.43), pos(0.66, 1.67, 0.68), 0.022, '#efefdd');
  parts.add('hoop', '#feffc9', pos(0.7, 1.82, 0.73), [0.136, 0.18, 0.18], -0.6);
}

function buildCourts(arena: Arena, courts: DirectorCourt[], filter: CourtState | null) {
  const parts = new Parts();
  const mats = { live: '#13ca8a', pending: '#2385a3', idle: '#466183' };
  courts.forEach((court, index) => {
    const { x, z } = arena.positions[index];
    const dim = filter && court.state !== filter;
    parts.add('wash', dim ? '#8d99b9' : '#ffffff', [x, 0.01, z], [SPAN_X, 1, SPAN_Z]);
    parts.add('mat', dim ? '#1a2a40' : mats[court.state], [x, 0.047, z], [7.42, 1, 14.86]);
    parts.add('lines', dim ? '#36445a' : '#ffffff', [x, 0.052, z], [7.42, 1, 14.86]);
    const border = dim ? '#36445a' : courtStates[court.state].color;
    for (const s of [-1, 1]) {
      parts.add('light', border, [x + s * 3.66, 0.052, z], [0.1, 0.012, 14.86]);
      parts.add('light', border, [x, 0.052, z + s * 7.38], [7.42, 0.012, 0.1]);
      const post = x + s * 3.26;
      parts.add('box', '#142943', [post, 0.16, z], [0.42, 0.22, 0.5]);
      parts.rod([post, 0.23, z], [post, 1.65, z], 0.065, '#ffbf54');
      const match = court.live[0];
      if (!match || dim) continue;
      const doubles = (match.itemTypeLabel ?? match.eventTypeLabel).includes('双');
      athlete(parts, x + (doubles ? 1.2 : 0.58) * s, z - s * 3.9, s);
      if (doubles) athlete(parts, x - s * 1.28, z - s * 2.5, s);
    }
    parts.add('net', '#ffffff', [x, 1.2, z], [6.48, 0.78, 1]);
    parts.add('light', '#ffffff', [x, 1.59, z], [6.5, 0.085, 0.043]);
    parts.add('box', '#b4d7eb', [x, 0.81, z], [6.5, 0.025, 0.04]);
  });
  return parts.create();
}

function dispose(root: THREE.Object3D) {
  root.traverse(object => {
    if (object instanceof THREE.Mesh) {
      object.geometry.dispose();
      object.material.map?.dispose();
      object.material.dispose();
      if (object instanceof THREE.InstancedMesh) object.dispose();
    }
  });
  root.removeFromParent();
}

export function createStadium(canvas: HTMLCanvasElement) {
  const context = canvas.getContext('webgl2', { antialias: true, alpha: true });
  if (!context) return null;
  const renderer = new THREE.WebGLRenderer({ canvas, context, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(fieldOfView, 1, 0.1, 3000);
  const key = new THREE.DirectionalLight('#fff5ec', 2.15);
  key.position.set(-35, 64, 30);
  scene.add(key, new THREE.HemisphereLight('#e2f3ff', '#9bbae3', 1.95));
  let layoutKey = '', stateKey = '';
  let hall: THREE.Group, playing: THREE.Group;
  let rigs: THREE.Group[] = [];
  const marker = new Parts();
  for (const s of [-1, 1]) {
    marker.add('light', '#d1ff52', [s * 3.86, 0.06, 0], [0.17, 0.06, 15.44]);
    marker.add('light', '#d1ff52', [0, 0.06, s * 7.63], [7.88, 0.06, 0.17]);
  }
  const highlight = marker.create();
  scene.add(highlight);

  return {
    render(arena: Arena, courts: DirectorCourt[], selectedId: string | null, filter: CourtState | null) {
      const { view, distance } = arena;
      const layout = [arena.rows, arena.columns, arena.tiers].join('-');
      if (layoutKey !== layout) {
        if (hall) dispose(hall);
        hall = buildHall(arena);
        rigs.forEach(dispose);
        rigs = buildLightRig(arena);
        scene.add(...rigs);
        scene.add(hall);
        layoutKey = layout;
        stateKey = '';
      }
      // 每次计分只更新场牌，开赛、改场和结束才需要重建场上的球员。
      const states = (filter ?? '') + courts.map(c => c.state + (c.live[0]?.itemTypeLabel ?? c.live[0]?.eventTypeLabel ?? '')).join('|');
      if (stateKey !== states) {
        if (playing) dispose(playing);
        playing = buildCourts(arena, courts, filter);
        scene.add(playing);
        stateKey = states;
      }
      const index = courts.findIndex(c => c.venue.id === selectedId);
      const center = arena.positions[index];
      for (const rig of rigs) rig.visible = view.pitch < 1.34 && Math.cos(view.yaw - rig.rotation.y) > 0.14;
      highlight.visible = !!center;
      if (center) highlight.position.set(center.x, 0, center.z);
      const w = canvas.clientWidth, h = canvas.clientHeight;
      if (!w || !h) return;
      if (canvas.width !== Math.floor(w * renderer.getPixelRatio()) || canvas.height !== Math.floor(h * renderer.getPixelRatio())) {
        renderer.setSize(w, h, false);
      }
      camera.aspect = w / h;
      camera.near = distance * 0.01;
      camera.updateProjectionMatrix();
      const sin = Math.sin(view.yaw), cos = Math.cos(view.yaw);
      const tilt = Math.sin(view.pitch), rise = Math.cos(view.pitch);
      camera.position.set(view.targetX + distance * sin * rise, distance * tilt, view.targetZ + distance * cos * rise);
      camera.up.set(-sin * tilt, rise, -cos * tilt);
      camera.lookAt(view.targetX, 0, view.targetZ);
      renderer.render(scene, camera);
    },
    dispose() {
      dispose(scene);
      renderer.dispose();
    },
  };
}
