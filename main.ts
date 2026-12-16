import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

// ============================================================================
// Loaf Achieved: A Flour-Dusted Robot's First Sourdough
// Deterministic 3D SDF Raymarcher + Volumetric Flour & Warm Film Post-Process
// Zero external dependencies; Node 22 built-ins only.
// ============================================================================

const WIDTH = 1024;
const HEIGHT = 1024;

// --- Math helpers ---
const clamp = (x: number, a: number, b: number): number => (x < a ? a : x > b ? b : x);
const mix = (a: number, b: number, t: number): number => a + (b - a) * t;
const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};
const smin = (a: number, b: number, k: number): number => {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
};
const smax = (a: number, b: number, k: number): number => -smin(-a, -b, k);

// Deterministic hash & 3D value noise (zero Math.random)
function hash3(x: number, y: number, z: number): number {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(z, 2147483647);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

function noise3(x: number, y: number, z: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fy = y - iy;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const uz = fz * fz * (3 - 2 * fz);

  const n000 = hash3(ix, iy, iz);
  const n100 = hash3(ix + 1, iy, iz);
  const n010 = hash3(ix, iy + 1, iz);
  const n110 = hash3(ix + 1, iy + 1, iz);
  const n001 = hash3(ix, iy, iz + 1);
  const n101 = hash3(ix + 1, iy, iz + 1);
  const n011 = hash3(ix, iy + 1, iz + 1);
  const n111 = hash3(ix + 1, iy + 1, iz + 1);

  const nx00 = n000 + (n100 - n000) * ux;
  const nx10 = n010 + (n110 - n010) * ux;
  const nx01 = n001 + (n101 - n001) * ux;
  const nx11 = n011 + (n111 - n011) * ux;
  const nxy0 = nx00 + (nx10 - nx00) * uy;
  const nxy1 = nx01 + (nx11 - nx01) * uy;
  return nxy0 + (nxy1 - nxy0) * uz;
}

function fbm3(x: number, y: number, z: number): number {
  let v = 0;
  let a = 0.5;
  for (let i = 0; i < 3; i++) {
    v += a * noise3(x, y, z);
    x = x * 2.03 + 17.1;
    y = y * 2.01 - 9.3;
    z = z * 2.05 + 31.7;
    a *= 0.5;
  }
  return v;
}

function fbm2(x: number, y: number): number {
  return fbm3(x, y, 3.7);
}

// --- SDF Primitives ---
function sdSphere(px: number, py: number, pz: number, r: number): number {
  return Math.hypot(px, py, pz) - r;
}

function sdEllipsoid(
  px: number,
  py: number,
  pz: number,
  rx: number,
  ry: number,
  rz: number,
): number {
  const k0 = Math.hypot(px / rx, py / ry, pz / rz);
  if (k0 < 1e-6) return -Math.min(rx, ry, rz);
  const k1 = Math.hypot(px / (rx * rx), py / (ry * ry), pz / (rz * rz));
  return (k0 * (k0 - 1.0)) / k1;
}

function sdRoundBox(
  px: number,
  py: number,
  pz: number,
  bx: number,
  by: number,
  bz: number,
  r: number,
): number {
  const qx = Math.abs(px) - bx;
  const qy = Math.abs(py) - by;
  const qz = Math.abs(pz) - bz;
  const mx = qx > 0 ? qx : 0;
  const my = qy > 0 ? qy : 0;
  const mz = qz > 0 ? qz : 0;
  return Math.hypot(mx, my, mz) + Math.min(Math.max(qx, Math.max(qy, qz)), 0) - r;
}

function sdCapsule(
  px: number,
  py: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  r: number,
): number {
  const pax = px - ax;
  const pay = py - ay;
  const paz = pz - az;
  const bax = bx - ax;
  const bay = by - ay;
  const baz = bz - az;
  const h = clamp((pax * bax + pay * bay + paz * baz) / (bax * bax + bay * bay + baz * baz), 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h, paz - baz * h) - r;
}

function sdTaperedCapsule(
  px: number,
  py: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  ra: number,
  rb: number,
): number {
  const pax = px - ax;
  const pay = py - ay;
  const paz = pz - az;
  const bax = bx - ax;
  const bay = by - ay;
  const baz = bz - az;
  const h = clamp((pax * bax + pay * bay + paz * baz) / (bax * bax + bay * bay + baz * baz), 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h, paz - baz * h) - mix(ra, rb, h);
}

function sdCylinderY(px: number, py: number, pz: number, r: number, h: number): number {
  const dx = Math.hypot(px, pz) - r;
  const dy = Math.abs(py) - h;
  return Math.min(Math.max(dx, dy), 0) + Math.hypot(dx > 0 ? dx : 0, dy > 0 ? dy : 0);
}

function sdCylinderX(px: number, py: number, pz: number, r: number, h: number): number {
  const dr = Math.hypot(py, pz) - r;
  const dx = Math.abs(px) - h;
  return Math.min(Math.max(dr, dx), 0) + Math.hypot(dr > 0 ? dr : 0, dx > 0 ? dx : 0);
}

function sdTorusY(px: number, py: number, pz: number, R: number, r: number): number {
  const qx = Math.hypot(px, pz) - R;
  return Math.hypot(qx, py) - r;
}

// --- Material IDs ---
const MAT_COUNTER = 1;
const MAT_ROBOT_TEAL = 2;
const MAT_ROBOT_CREAM = 3;
const MAT_ROBOT_BRASS = 4;
const MAT_ROBOT_DARK = 5;
const MAT_ROBOT_SCREEN = 6;
const MAT_APRON = 7;
const MAT_BOARD = 8;
const MAT_LOAF_CRUST = 9;
const MAT_LOAF_CRUMB = 10;
const MAT_FLOUR_MOUND = 11;
const MAT_FLOUR_BAG = 12;
const MAT_BOWL = 13;
const MAT_WOOD_PROP = 14;
const MAT_CHEF_HAT = 15;
const MAT_WALL = 16;

// --- Scene Constants & Transforms ---
// Robot stands at x = -0.10, y = 0, z = 0.15
const ROB_X = -0.10;
const ROB_Z = 0.15;

// Head tilt (slight proud tilt to viewer's left + slight upward tilt)
const HEAD_CX = ROB_X;
const HEAD_CY = 1.46;
const HEAD_CZ = ROB_Z + 0.03;
const HEAD_ROLL = 0.085; // radians
const HEAD_COS_R = Math.cos(HEAD_ROLL);
const HEAD_SIN_R = Math.sin(HEAD_ROLL);
const HEAD_PITCH = -0.09; // looking slightly up toward viewer/loaf
const HEAD_COS_P = Math.cos(HEAD_PITCH);
const HEAD_SIN_P = Math.sin(HEAD_PITCH);

// Tilted wooden board + lopsided loaf
const BOARD_CX = 0.04;
const BOARD_CY = 2.13;
const BOARD_CZ = 0.18;
const BOARD_TILT = -0.205; // tilts down to the right (~11.7 deg)
const BOARD_COS = Math.cos(BOARD_TILT);
const BOARD_SIN = Math.sin(BOARD_TILT);

// Helper to transform world -> head local
function toHeadLocal(x: number, y: number, z: number): [number, number, number] {
  const dx = x - HEAD_CX;
  const dy = y - HEAD_CY;
  const dz = z - HEAD_CZ;
  // Un-roll (Z axis)
  const rx = dx * HEAD_COS_R + dy * HEAD_SIN_R;
  const ry = -dx * HEAD_SIN_R + dy * HEAD_COS_R;
  // Un-pitch (X axis)
  const py = ry * HEAD_COS_P - dz * HEAD_SIN_P;
  const pz = ry * HEAD_SIN_P + dz * HEAD_COS_P;
  return [rx, py, pz];
}

// Helper to transform world -> board local
function toBoardLocal(x: number, y: number, z: number): [number, number, number] {
  const dx = x - BOARD_CX;
  const dy = y - BOARD_CY;
  const dz = z - BOARD_CZ;
  const bx = dx * BOARD_COS + dy * BOARD_SIN;
  const by = -dx * BOARD_SIN + dy * BOARD_COS;
  return [bx, by, dz];
}

// Shared hit result (mutated in-place to avoid GC pressure inside raymarch loop)
interface HitInfo {
  d: number;
  mat: number;
}
const tmpHit: HitInfo = { d: 1e9, mat: 0 };

// --- Bounding Spheres for Fast Ray Pruning ---
function raySphereHit(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  cx: number,
  cy: number,
  cz: number,
  r: number,
): boolean {
  const mx = ox - cx;
  const my = oy - cy;
  const mz = oz - cz;
  const b = mx * dx + my * dy + mz * dz;
  const c = mx * mx + my * my + mz * mz - r * r;
  if (c > 0 && b > 0) return false;
  return b * b - c >= 0;
}

// --- SDF: Robot ---
function evalRobot(x: number, y: number, z: number, out: HitInfo): void {
  let d = out.d;
  let mat = out.mat;

  const rx = x - ROB_X;
  const rz = z - ROB_Z;

  // Quick coarse skip for robot
  if (Math.hypot(rx, y - 1.15, rz) - 1.38 > d) return;

  // 1. Feet & Legs (sturdy proud heroic stance)
  // Left foot slightly forward, right foot planted wide
  const lx = rx + 0.23;
  const lz = rz - 0.06;
  const dFootL = smax(
    sdEllipsoid(lx, y - 0.07, lz - 0.05, 0.145, 0.10, 0.21),
    -y,
    0.02,
  );
  const rfx = rx - 0.24;
  const rfz = rz + 0.02;
  const dFootR = smax(
    sdEllipsoid(rfx, y - 0.07, rfz - 0.05, 0.145, 0.10, 0.21),
    -y,
    0.02,
  );
  const dFeet = Math.min(dFootL, dFootR);
  if (dFeet < d) {
    d = dFeet;
    mat = MAT_ROBOT_TEAL;
  }

  // Foot rubber soles
  const dSoleL = smax(sdEllipsoid(lx, y - 0.02, lz - 0.05, 0.15, 0.04, 0.215), -y, 0.01);
  const dSoleR = smax(sdEllipsoid(rfx, y - 0.02, rfz - 0.05, 0.15, 0.04, 0.215), -y, 0.01);
  const dSoles = Math.min(dSoleL, dSoleR);
  if (dSoles < d) {
    d = dSoles;
    mat = MAT_ROBOT_DARK;
  }

  // Legs (brass segmented)
  const dLegL = sdCapsule(rx, y, rz, -0.22, 0.12, 0.04, -0.18, 0.44, 0.0, 0.068);
  const dLegR = sdCapsule(rx, y, rz, 0.23, 0.12, -0.02, 0.18, 0.44, 0.0, 0.068);
  // Subtle accordion rings on legs
  const legRing = Math.sin(y * 65) * 0.006;
  const dLegs = Math.min(dLegL, dLegR) + legRing;
  if (dLegs < d) {
    d = dLegs;
    mat = MAT_ROBOT_BRASS;
  }

  // 2. Plump Vintage Kitchen Torso (chubby rounded toaster/kettle shape)
  // Chest puffed out slightly forward for proud stance
  const ty = y - 0.72;
  const torsoWidth = 0.36 - ty * 0.14;
  const torsoDepth = 0.31 - ty * 0.10;
  let dTorso = sdRoundBox(rx, ty, rz - 0.02, torsoWidth, 0.28, torsoDepth, 0.13);
  // Smooth belly swell
  const dBelly = sdEllipsoid(rx, ty + 0.05, rz - 0.06, 0.43, 0.35, 0.37);
  dTorso = smin(dTorso, dBelly, 0.12);
  if (dTorso < d) {
    d = dTorso;
    mat = MAT_ROBOT_TEAL;
  }

  // Cream vintage trim stripe/collar at shoulders
  const dCollar = sdTorusY(rx, y - 1.08, rz - 0.01, 0.22, 0.042);
  if (dCollar < d) {
    d = dCollar;
    mat = MAT_ROBOT_CREAM;
  }

  // Neck brass cylinder
  const dNeck = sdCylinderY(rx, y - 1.14, rz - 0.01, 0.12, 0.09);
  if (dNeck < d) {
    d = dNeck;
    mat = MAT_ROBOT_BRASS;
  }

  // 3. Cute Kitchen Apron draped over front of torso
  // Curved shell slightly outside torso front
  if (rz > -0.15 && y > 0.30 && y < 1.08) {
    // Bib (upper chest) + Skirt (lower belly)
    const apronBib = sdRoundBox(rx, y - 0.85, rz - 0.37, 0.17, 0.15, 0.03, 0.025);
    const skirtFlare = (0.72 - y) * 0.22;
    const apronSkirt = sdRoundBox(
      rx,
      y - 0.56,
      rz - (0.37 + Math.max(0, skirtFlare * 0.45)),
      0.27 + Math.max(0, skirtFlare),
      0.21,
      0.04,
      0.03,
    );
    let dApron = smin(apronBib, apronSkirt, 0.05);
    // Curve the apron gently around the belly cylinder
    const curveBack = rx * rx * 0.38;
    const dApronCurved = sdRoundBox(
      rx,
      y - 0.68,
      rz - (0.41 - curveBack),
      0.29 + Math.max(0, (0.7 - y) * 0.16),
      0.30,
      0.022,
      0.02,
    );
    // Cut top corners to make classic apron bib silhouette
    const cutL = sdRoundBox(rx + 0.29, y - 0.94, rz - 0.30, 0.12, 0.14, 0.25, 0.03);
    const cutR = sdRoundBox(rx - 0.29, y - 0.94, rz - 0.30, 0.12, 0.14, 0.25, 0.03);
    dApron = smax(dApronCurved, -Math.min(cutL, cutR), 0.02);
    // Subtle cloth ruffle at bottom hem
    dApron += Math.sin(rx * 28.0) * 0.005 * smoothstep(0.55, 0.38, y);

    // Front pocket on apron
    const dPocket = sdRoundBox(rx, y - 0.54, rz - (0.43 - rx * rx * 0.38), 0.135, 0.085, 0.018, 0.015);
    dApron = smin(dApron, dPocket, 0.015);

    if (dApron < d) {
      d = dApron;
      mat = MAT_APRON;
    }

    // Apron waist tie strap wrapping around sides
    const dTie = sdTorusY(rx, y - 0.76, rz - 0.02, 0.435, 0.022);
    if (dTie < d) {
      d = dTie;
      mat = MAT_APRON;
    }

    // Cute tiny wooden spoon peeking out of apron pocket!
    const dSpoonHandle = sdCapsule(rx, y, rz, 0.05, 0.56, 0.43, 0.11, 0.72, 0.44, 0.014);
    const dSpoonHead = sdEllipsoid(rx - 0.115, y - 0.74, rz - 0.44, 0.032, 0.044, 0.014);
    const dSpoon = smin(dSpoonHandle, dSpoonHead, 0.012);
    if (dSpoon < d) {
      d = dSpoon;
      mat = MAT_WOOD_PROP;
    }
  }

  // 4. Arms raised high in triumphant hoist!
  // Shoulder sockets (brass balls)
  const dShL = sdSphere(rx + 0.43, y - 0.96, rz, 0.095);
  const dShR = sdSphere(rx - 0.43, y - 0.96, rz, 0.095);
  // Left arm: curves out and up to grip left underside of tilted board (higher side!)
  // Board left grip point in world: approx (-0.52, 2.18, 0.16) => relative to ROB: (-0.42, 2.18, 0.01)
  const dArmL1 = sdTaperedCapsule(rx, y, rz, -0.44, 0.96, 0.0, -0.74, 1.48, 0.06, 0.068, 0.062);
  const dArmL2 = sdTaperedCapsule(rx, y, rz, -0.74, 1.48, 0.06, -0.54, 2.14, 0.04, 0.062, 0.058);
  // Right arm: curves out and up to grip right underside of tilted board (lower side!)
  // Board right grip point in world: approx (+0.58, 1.97, 0.16) => relative to ROB: (+0.68, 1.97, 0.01)
  const dArmR1 = sdTaperedCapsule(rx, y, rz, 0.44, 0.96, 0.0, 0.78, 1.42, 0.06, 0.068, 0.062);
  const dArmR2 = sdTaperedCapsule(rx, y, rz, 0.78, 1.42, 0.06, 0.64, 1.96, 0.04, 0.062, 0.058);

  const dArmL = smin(dArmL1, dArmL2, 0.08);
  const dArmR = smin(dArmR1, dArmR2, 0.08);
  const dArms = Math.min(dArmL, dArmR);
  if (dArms < d) {
    d = dArms;
    mat = MAT_ROBOT_CREAM;
  }

  // Brass elbow joints & shoulder sockets
  const dElbL = sdSphere(rx + 0.74, y - 1.48, rz - 0.06, 0.075);
  const dElbR = sdSphere(rx - 0.78, y - 1.42, rz - 0.06, 0.075);
  const dJoints = Math.min(Math.min(dShL, dShR), Math.min(dElbL, dElbR));
  if (dJoints < d) {
    d = dJoints;
    mat = MAT_ROBOT_BRASS;
  }

  // Cute chunky mitten hands gripping the board underside
  const dHandL = sdEllipsoid(rx + 0.52, y - 2.16, rz - 0.06, 0.105, 0.082, 0.11);
  const dHandR = sdEllipsoid(rx - 0.62, y - 1.97, rz - 0.06, 0.105, 0.082, 0.11);
  const dHands = Math.min(dHandL, dHandR);
  if (dHands < d) {
    d = dHands;
    mat = MAT_ROBOT_TEAL;
  }

  // 5. Charming Retro-TV / Toaster Head (slightly tilted proudly)
  const [hx, hy, hz] = toHeadLocal(x, y, z);

  // Main rounded head shell
  const dHeadShell = sdRoundBox(hx, hy, hz, 0.34, 0.24, 0.24, 0.13);
  // Subtle cheek puffiness at bottom of head for extra friendliness
  const dCheeks = sdEllipsoid(hx, hy + 0.07, hz - 0.03, 0.44, 0.26, 0.33);
  let dHead = smin(dHeadShell, dCheeks, 0.11);

  // Recessed face cavity on front of head
  const dRecess = sdRoundBox(hx, hy + 0.005, hz - 0.38, 0.30, 0.19, 0.08, 0.08);
  const dHeadCarved = smax(dHead, -dRecess, 0.025);
  if (dHeadCarved < d) {
    d = dHeadCarved;
    mat = MAT_ROBOT_TEAL;
  }

  // Cream retro bezel ring framing the face screen
  const dBezelOuter = sdRoundBox(hx, hy + 0.005, hz - 0.30, 0.335, 0.225, 0.035, 0.095);
  const dBezelInner = sdRoundBox(hx, hy + 0.005, hz - 0.31, 0.295, 0.185, 0.09, 0.08);
  const dBezel = smax(dBezelOuter, -dBezelInner, 0.01);
  if (dBezel < d) {
    d = dBezel;
    mat = MAT_ROBOT_CREAM;
  }

  // Glossy dark curved face visor screen
  const dScreen = sdEllipsoid(hx, hy + 0.005, hz - 0.20, 0.36, 0.245, 0.155);
  const dScreenMask = sdRoundBox(hx, hy + 0.005, hz - 0.30, 0.305, 0.195, 0.12, 0.08);
  const dVisor = Math.max(dScreen, dScreenMask);
  if (dVisor < d) {
    d = dVisor;
    mat = MAT_ROBOT_SCREEN;
  }

  // Retro oven-timer ear knobs on left & right of head
  const dEarL = sdCylinderX(hx + 0.48, hy, hz, 0.095, 0.045);
  const dEarR = sdCylinderX(hx - 0.48, hy, hz, 0.095, 0.045);
  const dEarCapL = sdCylinderX(hx + 0.53, hy, hz, 0.062, 0.022);
  const dEarCapR = sdCylinderX(hx - 0.53, hy, hz, 0.062, 0.022);
  const dEars = Math.min(dEarL, dEarR);
  if (dEars < d) {
    d = dEars;
    mat = MAT_ROBOT_BRASS;
  }
  const dEarCaps = Math.min(dEarCapL, dEarCapR);
  if (dEarCaps < d) {
    d = dEarCaps;
    mat = MAT_ROBOT_CREAM;
  }

  // Cute tiny jaunty chef toque perched on the left-top of head (clear of the raised board!)
  // Positioned at local (-0.18, +0.39, -0.02), tilted left so it never collides with board above
  const cx0 = hx + 0.19;
  const cy0 = hy - 0.37;
  const cz0 = hz + 0.01;
  const ct = 0.32;
  const ccos = Math.cos(ct);
  const csin = Math.sin(ct);
  const chx = cx0 * ccos - cy0 * csin;
  const chy = cx0 * csin + cy0 * ccos;
  if (Math.hypot(chx, chy - 0.08, cz0) < 0.35) {
    const dBand = sdCylinderY(chx, chy - 0.02, cz0, 0.125, 0.06);
    const dPuff1 = sdSphere(chx - 0.06, chy - 0.12, cz0 + 0.03, 0.095);
    const dPuff2 = sdSphere(chx + 0.07, chy - 0.11, cz0 + 0.02, 0.092);
    const dPuff3 = sdSphere(chx, chy - 0.15, cz0 - 0.04, 0.10);
    const dHat = smin(dBand, smin(dPuff1, smin(dPuff2, dPuff3, 0.05), 0.05), 0.04);
    if (dHat < d) {
      d = dHat;
      mat = MAT_CHEF_HAT;
    }
  }

  out.d = d;
  out.mat = mat;
}

// --- SDF: Wooden Board + Hilariously Lopsided Sourdough Loaf ---
function evalLoafAndBoard(x: number, y: number, z: number, out: HitInfo): void {
  let d = out.d;
  let mat = out.mat;

  if (Math.hypot(x - BOARD_CX, y - (BOARD_CY + 0.32), z - BOARD_CZ) - 1.35 > d) return;

  const [bx, by, bz] = toBoardLocal(x, y, z);

  // 1. Rustic Wooden Bread Paddle / Board
  const dBoardMain = sdRoundBox(bx, by, bz, 0.80, 0.038, 0.44, 0.032);
  // Paddle handle extending to the left
  const dHandle = sdRoundBox(bx + 1.02, by, bz, 0.25, 0.026, 0.11, 0.022);
  // Hanging hole in handle
  const dHole = sdCylinderY(bx + 1.18, by, bz, 0.038, 0.08);
  const dBoard = smax(smin(dBoardMain, dHandle, 0.04), -dHole, 0.01);
  if (dBoard < d) {
    d = dBoard;
    mat = MAT_BOARD;
  }

  // 2. Hilariously Lopsided, Sagging Sourdough Loaf!
  // Sits on top of board (by >= 0.04), leaning and drooping comically to the right (+bx)
  // Left side: tall proud puffed artisan dome with dramatic flared sourdough ear
  // Right side: slumped, squished, overhanging belly sliding toward/past right edge of board!
  const lx = bx - 0.04;
  const ly = by - 0.05;
  const lz = bz;

  // Tall proud left-center dome (tilted slightly right as it leans!)
  const leanX = lx - ly * 0.28;
  const dDomeL = sdEllipsoid(leanX + 0.24, ly - 0.34, lz, 0.44, 0.39, 0.38);

  // Mid slumped waist (deflated pinch on upper right, bulging belly below)
  const dBellyMid = sdEllipsoid(lx - 0.12, ly - 0.22, lz - 0.02, 0.45, 0.27, 0.39);

  // Comical heavy drooping right overhang lobe (hanging slightly DOWN past the board edge!)
  const overhangDrop = smoothstep(0.35, 0.92, lx) * 0.22;
  const dSagR = sdEllipsoid(lx - 0.56, ly - 0.14 + overhangDrop, lz + 0.02, 0.34, 0.21, 0.32);

  // Combine lobes smoothly
  let dLoaf = smin(dDomeL, dBellyMid, 0.16);
  dLoaf = smin(dLoaf, dSagR, 0.14);

  // Flatten the bottom where it rests on the board (except the drooping tip past bx > 0.76!)
  const onBoardMask = smoothstep(0.84, 0.68, bx);
  const flatBottom = -(by - 0.055);
  if (onBoardMask > 0.01) {
    dLoaf = smax(dLoaf, flatBottom * onBoardMask - (1 - onBoardMask) * 0.5, 0.06);
  }

  // Comical deflated dimple on upper right shoulder (makes the lopsidedness instantly funny!)
  const dDimple = sdEllipsoid(lx - 0.28, ly - 0.46, lz - 0.08, 0.26, 0.18, 0.24);
  dLoaf = smax(dLoaf, -dDimple, 0.09);

  // Rustic organic surface lumps & blisters
  const lump =
    (fbm3(lx * 4.5, ly * 4.5, lz * 4.5) - 0.5) * 0.042 +
    Math.sin(lx * 13 + lz * 9) * 0.008;
  dLoaf += lump;

  // Dramatic Artisan Sourdough Score Slash + Flared "Ear" across the puffed left-top dome!
  // Diagonal curved groove running from (-0.42, 0.54, +0.20) to (+0.08, 0.60, -0.18)
  const slashU = (lx + 0.18) * 0.82 - lz * 0.57;
  const slashV = (lx + 0.18) * 0.57 + lz * 0.82;
  const slashArc = slashV - 0.08 * Math.sin(slashU * 4.2);
  const slashLenMask = smoothstep(0.42, 0.28, Math.abs(slashU));
  const slashTopMask = smoothstep(0.28, 0.48, ly);

  // Flared crispy ear lip sticking up along one side of the score
  const earLip =
    Math.exp(-Math.pow((slashArc + 0.075) / 0.055, 2)) *
    slashLenMask *
    slashTopMask *
    0.072;
  dLoaf -= earLip;

  // Deep open score cavity revealing golden-amber inner crumb
  const slashCarve =
    Math.exp(-Math.pow((slashArc - 0.025) / 0.075, 2)) *
    slashLenMask *
    slashTopMask *
    0.095;
  const dLoafScored = dLoaf + slashCarve;

  if (dLoafScored < d) {
    d = dLoafScored;
    // Inside the score slash -> golden airy crumb; outside -> mahogany/golden crust
    mat = slashCarve > 0.030 ? MAT_LOAF_CRUMB : MAT_LOAF_CRUST;
  }

  out.d = d;
  out.mat = mat;
}

// --- SDF: Countertop Storytelling Props (Spilled Flour Bag, Flour Mounds, Rolling Pin, Bowl) ---
function evalProps(x: number, y: number, z: number, out: HitInfo): void {
  let d = out.d;
  let mat = out.mat;

  // Only near countertop height
  if (y > 1.15 && d < y - 1.15) return;

  // 1. Spilled Flour Mound spreading across the left/front counter around the bag and robot feet
  const fmx = x + 0.88;
  const fmz = z - 0.42;
  const distMound = Math.hypot(fmx * 0.85, fmz * 1.1);
  if (distMound < 1.35 && y < 0.45) {
    const moundNoise = (fbm2(x * 3.8, z * 3.8) - 0.5) * 0.05;
    const hMound =
      0.16 * Math.exp(-distMound * distMound * 3.2) +
      0.065 * Math.exp(-Math.pow(Math.hypot(x + 0.35, z - 0.62), 2) * 5.5) +
      moundNoise * Math.exp(-distMound * 1.4);
    const dMound = y - Math.max(0.0, hMound);
    if (hMound > 0.008 && dMound < d) {
      d = dMound;
      mat = MAT_FLOUR_MOUND;
    }
  }

  // 2. Toppled Paper Flour Bag on the left (x = -1.42, z = 0.25), mouth open toward robot!
  const bx0 = x + 1.44;
  const by0 = y - 0.24;
  const bz0 = z - 0.22;
  if (Math.hypot(bx0, by0, bz0) - 0.65 < d) {
    // Rotated horizontally, tilted slightly toward right/front
    const ang = -0.35;
    const c = Math.cos(ang);
    const s = Math.sin(ang);
    const lx = bx0 * c - bz0 * s;
    const lz = bx0 * s + bz0 * c;
    // Plump crumpled paper sack lying on its side
    const crinkle = (fbm3(lx * 6, by0 * 6, lz * 6) - 0.5) * 0.025;
    const bagTaper = 1.0 - smoothstep(0.1, 0.42, lx) * 0.22;
    let dBag =
      sdRoundBox(lx, by0, lz, 0.36, 0.19 * bagTaper, 0.22 * bagTaper, 0.085) + crinkle;
    // Open collapsed mouth facing right (+lx)
    const dMouth = sdEllipsoid(lx - 0.38, by0 - 0.01, lz, 0.18, 0.12, 0.15);
    dBag = smax(dBag, -dMouth, 0.03);
    // Flatten underside against counter
    dBag = smax(dBag, -y, 0.02);
    if (dBag < d) {
      d = dBag;
      mat = MAT_FLOUR_BAG;
    }
  }

  // 3. Flour-dusted wooden rolling pin resting diagonally in front-left
  if (Math.hypot(x + 1.05, y - 0.08, z - 0.92) - 0.55 < d) {
    const dRollBody = sdCapsule(x, y, z, -1.32, 0.075, 0.82, -0.78, 0.075, 1.02, 0.068);
    const dRollH1 = sdCapsule(x, y, z, -1.45, 0.075, 0.77, -1.32, 0.075, 0.82, 0.026);
    const dRollH2 = sdCapsule(x, y, z, -0.78, 0.075, 1.02, -0.65, 0.075, 1.07, 0.026);
    const dPin = Math.min(dRollBody, Math.min(dRollH1, dRollH2));
    if (dPin < d) {
      d = dPin;
      mat = MAT_WOOD_PROP;
    }
  }

  // 4. Warm Ceramic Mixing Bowl on the right counter (x = 1.32, z = 0.45) for balanced framing
  const mbx = x - 1.32;
  const mby = y - 0.24;
  const mbz = z - 0.45;
  if (Math.hypot(mbx, mby, mbz) - 0.55 < d) {
    const dOuter = sdEllipsoid(mbx, mby + 0.05, mbz, 0.34, 0.28, 0.34);
    const dCutTop = mby - 0.12;
    const dCutBot = -(y - 0.01);
    let dBowl = smax(dOuter, Math.max(dCutTop, dCutBot), 0.025);
    const dInner = sdEllipsoid(mbx, mby + 0.08, mbz, 0.295, 0.24, 0.295);
    dBowl = smax(dBowl, -dInner, 0.015);
    // Rim lip
    const dRim = sdTorusY(mbx, y - 0.355, mbz, 0.315, 0.022);
    dBowl = smin(dBowl, dRim, 0.015);
    if (dBowl < d) {
      d = dBowl;
      mat = MAT_BOWL;
    }
    // Wooden spoon resting in bowl
    const dBowlSpoon = sdCapsule(x, y, z, 1.24, 0.12, 0.42, 1.58, 0.62, 0.38, 0.022);
    if (dBowlSpoon < d) {
      d = dBowlSpoon;
      mat = MAT_WOOD_PROP;
    }
  }

  out.d = d;
  out.mat = mat;
}

// --- Full Scene SDF ---
function mapScene(
  x: number,
  y: number,
  z: number,
  checkRobot: boolean,
  checkLoaf: boolean,
  checkProps: boolean,
  out: HitInfo,
): void {
  // Countertop plane (y = 0) and cozy kitchen back wall (z = -2.25)
  let d = y;
  let mat = MAT_COUNTER;

  const dWall = z + 2.25;
  if (dWall < d) {
    d = dWall;
    mat = MAT_WALL;
  }

  // Cozy wooden back shelf on the wall (softly visible in background, y = 2.68, z = -1.95)
  if (z < -1.45 && y > 2.2) {
    const dShelf = sdRoundBox(x - 0.85, y - 2.62, z + 2.02, 1.25, 0.055, 0.22, 0.02);
    if (dShelf < d) {
      d = dShelf;
      mat = MAT_WOOD_PROP;
    }
    // Two soft background ceramic jars on the shelf (far right, clear of sourdough silhouette!)
    const dJar1 = sdCylinderY(x - 1.55, y - 2.90, z + 1.98, 0.14, 0.22);
    const dJar2 = sdCylinderY(x - 1.22, y - 2.83, z + 2.02, 0.11, 0.15);
    const dJars = Math.min(dJar1, dJar2);
    if (dJars < d) {
      d = dJars;
      mat = MAT_BOWL;
    }
  }

  out.d = d;
  out.mat = mat;

  if (checkRobot) evalRobot(x, y, z, out);
  if (checkLoaf) evalLoafAndBoard(x, y, z, out);
  if (checkProps) evalProps(x, y, z, out);
}

// Compute surface normal via tetrahedron finite differences
function calcNormal(
  x: number,
  y: number,
  z: number,
  cR: boolean,
  cL: boolean,
  cP: boolean,
): [number, number, number] {
  const e = 0.0022;
  const h: HitInfo = { d: 0, mat: 0 };
  mapScene(x + e, y - e, z - e, cR, cL, cP, h);
  const d1 = h.d;
  mapScene(x - e, y - e, z + e, cR, cL, cP, h);
  const d2 = h.d;
  mapScene(x - e, y + e, z - e, cR, cL, cP, h);
  const d3 = h.d;
  mapScene(x + e, y + e, z + e, cR, cL, cP, h);
  const d4 = h.d;
  const nx = d1 - d2 - d3 + d4;
  const ny = -d1 - d2 + d3 + d4;
  const nz = -d1 + d2 - d3 + d4;
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

// Soft shadow march toward key light
function calcSoftShadow(
  ox: number,
  oy: number,
  oz: number,
  lx: number,
  ly: number,
  lz: number,
  maxT: number,
  k: number,
): number {
  let res = 1.0;
  let t = 0.035;
  const h: HitInfo = { d: 0, mat: 0 };
  for (let i = 0; i < 28 && t < maxT; i++) {
    mapScene(ox + lx * t, oy + ly * t, oz + lz * t, true, true, true, h);
    if (h.d < 0.002) return 0.0;
    res = Math.min(res, (k * h.d) / t);
    t += clamp(h.d, 0.025, 0.25);
  }
  return clamp(res, 0, 1);
}

// Fast Ambient Occlusion (4 taps)
function calcAO(
  px: number,
  py: number,
  pz: number,
  nx: number,
  ny: number,
  nz: number,
  cR: boolean,
  cL: boolean,
  cP: boolean,
): number {
  let occ = 0.0;
  let sca = 1.0;
  const h: HitInfo = { d: 0, mat: 0 };
  for (let i = 1; i <= 4; i++) {
    const dist = 0.03 + 0.095 * i;
    mapScene(px + nx * dist, py + ny * dist, pz + nz * dist, cR, cL, cP, h);
    occ += (dist - h.d) * sca;
    sca *= 0.65;
  }
  return clamp(1.0 - 1.85 * occ, 0.15, 1.0);
}

// --- Expressive Robot Face Screen Shader ---
// Evaluates glowing warm hopeful eyes (left wide & sparkling, right squinting proudly!)
// plus happy little proud smile & warm blush cheeks!
function shadeRobotFace(
  hx: number,
  hy: number,
  hz: number,
): { r: number; g: number; b: number; emitR: number; emitG: number; emitB: number; flour: number } {
  // Base dark warm-charcoal glass screen
  let r = 0.028;
  let g = 0.036;
  let b = 0.048;

  let emitR = 0.0;
  let emitG = 0.0;
  let emitB = 0.0;

  // Subtle soft vignette glow inside visor
  const rad = Math.hypot(hx / 0.30, hy / 0.19);
  const bgGlow = Math.exp(-rad * rad * 1.4) * 0.05;
  emitR += bgGlow * 0.35;
  emitG += bgGlow * 0.65;
  emitB += bgGlow * 0.78;

  // --- LEFT EYE (viewer's left, hx < 0): Big wide hopeful sparkling eye! ---
  const elx = hx + 0.115;
  const ely = hy - 0.015;
  const dEyeL = Math.hypot(elx * 1.05, ely * 0.92);
  // Outer warm glow halo
  const glowL = Math.exp(-Math.pow(Math.max(0, dEyeL - 0.055) / 0.048, 2)) * 0.55;
  // Bright glowing eye iris (warm golden-amber-white, super friendly!)
  const irisL = smoothstep(0.068, 0.056, dEyeL);
  // Subtle happy lower-lid cheek push (makes eye look genuinely joyful & hopeful!)
  const lowerLid = smoothstep(-0.046, -0.028, ely - elx * elx * 1.8);
  const eyeLMask = irisL * lowerLid;

  // Dark pupil slightly looking up-right toward the viewer/loaf with shiny catchlights
  const pupilD = Math.hypot(elx - 0.008, ely - 0.010);
  const pupilMask = smoothstep(0.033, 0.025, pupilD);
  // Big glossy Pixar catchlight + secondary sparkle
  const catch1 = smoothstep(0.020, 0.012, Math.hypot(elx + 0.015, ely - 0.024));
  const catch2 = smoothstep(0.010, 0.005, Math.hypot(elx - 0.018, ely + 0.012));

  // Warm cyan-gold glowing eye color
  const eyeColR = mix(1.0, 0.25, pupilMask * 0.65) + catch1 * 1.2 + catch2 * 0.8;
  const eyeColG = mix(0.88, 0.20, pupilMask * 0.65) + catch1 * 1.2 + catch2 * 0.8;
  const eyeColB = mix(0.45, 0.12, pupilMask * 0.65) + catch1 * 1.1 + catch2 * 0.8;

  emitR += glowL * 0.95 + eyeLMask * eyeColR * 1.45;
  emitG += glowL * 0.72 + eyeLMask * eyeColG * 1.45;
  emitB += glowL * 0.25 + eyeLMask * eyeColB * 1.45;

  // --- RIGHT EYE (viewer's right, hx > 0): Proud happy squinting eye (`^` arc!) ---
  const erx = hx - 0.115;
  const ery = hy - 0.020;
  // Inverted parabola arc: y = 0.024 - 5.2 * x^2 for |x| < 0.072
  const arcX = clamp(erx, -0.068, 0.068);
  const arcY = 0.026 - 6.2 * arcX * arcX;
  const dSquint = Math.hypot(erx - arcX, ery - arcY);
  const squintCore = smoothstep(0.020, 0.011, dSquint);
  const squintGlow = Math.exp(-Math.pow(dSquint / 0.042, 2)) * 0.65;

  emitR += squintGlow * 1.0 + squintCore * 1.65;
  emitG += squintGlow * 0.78 + squintCore * 1.45;
  emitB += squintGlow * 0.28 + squintCore * 0.78;

  // --- EARNEST PROUD SMILE (cute glowing U-arc centered below eyes) ---
  const mx = clamp(hx, -0.052, 0.052);
  const my = -0.088 + 6.5 * mx * mx;
  const dMouth = Math.hypot(hx - mx, hy - my);
  const mouthCore = smoothstep(0.013, 0.006, dMouth);
  const mouthGlow = Math.exp(-Math.pow(dMouth / 0.028, 2)) * 0.45;
  emitR += mouthGlow * 1.0 + mouthCore * 1.35;
  emitG += mouthGlow * 0.72 + mouthCore * 1.15;
  emitB += mouthGlow * 0.28 + mouthCore * 0.55;

  // --- WARM ROSY CHEEK BLUSH DOTS (instantly doubles cuteness & warmth!) ---
  const blushL = Math.exp(-Math.pow(Math.hypot((hx + 0.185) * 0.8, (hy + 0.068) * 1.35) / 0.045, 2));
  const blushR = Math.exp(-Math.pow(Math.hypot((hx - 0.185) * 0.8, (hy + 0.068) * 1.35) / 0.045, 2));
  const blush = (blushL + blushR) * 0.48;
  emitR += blush * 1.2;
  emitG += blush * 0.36;
  emitB += blush * 0.28;

  // Subtle horizontal CRT scanline texture
  const scan = 0.93 + 0.07 * Math.sin(hy * 240.0);
  emitR *= scan;
  emitG *= scan;
  emitB *= scan;

  // Flour smudge on the top-left corner & lower-right edge of the glass visor (keeping eyes crystal-clear!)
  const smudgeNoise = fbm2(hx * 14 + 2.1, hy * 14 - 1.3);
  const cornerSmudge =
    smoothstep(0.18, 0.30, Math.hypot(hx + 0.16, hy - 0.14)) *
    smoothstep(0.42, 0.68, smudgeNoise);
  const visorFlour =
    smoothstep(0.19, 0.27, Math.hypot(hx + 0.04, hy - 0.01)) *
    smoothstep(0.48, 0.72, smudgeNoise) *
    0.72 +
    (1.0 - smoothstep(0.04, 0.14, Math.hypot(hx + 0.21, hy - 0.12))) *
      smoothstep(0.35, 0.65, smudgeNoise) *
      0.85;
  const flour = clamp(visorFlour * 0.85 + cornerSmudge * 0.15, 0, 0.82);

  // If flour sits on the glass, it softens the screen emission underneath
  const vis = 1.0 - flour * 0.88;
  emitR *= vis;
  emitG *= vis;
  emitB *= vis;

  return { r, g, b, emitR, emitG, emitB, flour };
}

// --- Material & Lighting Evaluation ---
// Warm morning key light from kitchen window on the upper-left-front
const KEY_LEN = Math.hypot(-0.62, 0.66, 0.42);
const KEY_X = -0.62 / KEY_LEN;
const KEY_Y = 0.66 / KEY_LEN;
const KEY_Z = 0.42 / KEY_LEN;

// Warm golden rim/backlight from the window behind-left
const RIM_LEN = Math.hypot(-0.55, 0.50, -0.66);
const RIM_X = -0.55 / RIM_LEN;
const RIM_Y = 0.50 / RIM_LEN;
const RIM_Z = -0.66 / RIM_LEN;

function shadeHit(
  px: number,
  py: number,
  pz: number,
  nx: number,
  ny: number,
  nz: number,
  vx: number,
  vy: number,
  vz: number,
  mat: number,
  cR: boolean,
  cL: boolean,
  cP: boolean,
): [number, number, number] {
  let ar = 0.8;
  let ag = 0.8;
  let ab = 0.8;
  let rough = 0.45;
  let specAmt = 0.25;
  let metallic = 0.0;
  let emitR = 0.0;
  let emitG = 0.0;
  let emitB = 0.0;
  let flourAmt = 0.0;

  const n3 = fbm3(px * 4.5, py * 4.5, pz * 4.5);
  const nFine = fbm3(px * 13.0, py * 13.0, pz * 13.0);

  if (mat === MAT_COUNTER) {
    // Warm honey-oak butcher block counter
    const plankId = Math.floor(pz * 3.5);
    const grain = fbm2(px * 3.0 + plankId * 7.3, pz * 22.0);
    const seam = smoothstep(0.015, 0.0, Math.abs(((pz * 3.5) % 1 + 1) % 1 - 0.5) - 0.48);
    const tone = 0.85 + 0.25 * grain - seam * 0.22;
    ar = 0.46 * tone;
    ag = 0.27 * tone;
    ab = 0.13 * tone;
    rough = 0.36;
    specAmt = 0.28;

    // Generous spilled flour dusting across the counter (heaviest on left near bag & around robot)
    const distLeft = Math.hypot((px + 0.72) * 0.72, (pz - 0.45) * 0.9);
    const distMid = Math.hypot((px + 0.05) * 0.85, (pz - 0.55) * 1.1);
    const dustBase =
      Math.exp(-distLeft * distLeft * 0.85) * 0.92 +
      Math.exp(-distMid * distMid * 1.45) * 0.58;
    const dustPat = smoothstep(0.28, 0.68, dustBase + (n3 - 0.5) * 0.48 + (nFine - 0.5) * 0.22);

    // Cute tiny robot flour footprints stepping forward on the counter!
    const fp1 = smoothstep(0.11, 0.07, Math.hypot((px + 0.35) * 1.1, (pz - 0.78) * 0.7));
    const fp2 = smoothstep(0.11, 0.07, Math.hypot((px - 0.12) * 1.1, (pz - 0.92) * 0.7));
    flourAmt = clamp(Math.max(dustPat * 0.92, (fp1 + fp2) * 0.88), 0, 0.96);
  } else if (mat === MAT_ROBOT_TEAL) {
    // Vintage KitchenAid robin's-egg mint/teal glossy enamel
    ar = 0.20;
    ag = 0.58;
    ab = 0.56;
    rough = 0.20;
    specAmt = 0.65;

    // Upward-facing & left-side flour dusting on robot's head, shoulders, cheeks, feet!
    const topDust = smoothstep(0.15, 0.75, ny) * smoothstep(0.32, 0.66, n3 + 0.14);
    const leftSplat = smoothstep(0.2, -0.45, px - ROB_X) * smoothstep(0.38, 0.72, n3);
    const headSplat =
      smoothstep(0.25, 0.05, Math.hypot(px - (ROB_X - 0.26), py - 1.62, pz - (ROB_Z + 0.22))) *
      smoothstep(0.32, 0.62, nFine);
    const footDust = smoothstep(0.22, 0.04, py) * smoothstep(0.30, 0.62, n3);
    flourAmt = clamp(topDust * 0.78 + leftSplat * 0.42 + headSplat * 0.85 + footDust * 0.75, 0, 0.92);
  } else if (mat === MAT_ROBOT_CREAM) {
    // Warm vintage vanilla cream enamel
    ar = 0.88;
    ag = 0.82;
    ab = 0.70;
    rough = 0.26;
    specAmt = 0.45;
    flourAmt = clamp(smoothstep(0.2, 0.8, ny) * smoothstep(0.38, 0.70, n3) * 0.7, 0, 0.75);
  } else if (mat === MAT_ROBOT_BRASS) {
    // Warm brushed antique brass/copper joints & ear dials
    ar = 0.82;
    ag = 0.58;
    ab = 0.24;
    rough = 0.24;
    specAmt = 0.85;
    metallic = 0.72;
    flourAmt = clamp(smoothstep(0.3, 0.85, ny) * smoothstep(0.42, 0.72, n3) * 0.55, 0, 0.6);
  } else if (mat === MAT_ROBOT_DARK) {
    ar = 0.14;
    ag = 0.15;
    ab = 0.17;
    rough = 0.65;
    specAmt = 0.15;
    flourAmt = clamp(smoothstep(0.15, 0.02, py) * 0.65, 0, 0.7);
  } else if (mat === MAT_ROBOT_SCREEN) {
    const [hx, hy, hz] = toHeadLocal(px, py, pz);
    const f = shadeRobotFace(hx, hy, hz);
    ar = f.r;
    ag = f.g;
    ab = f.b;
    emitR = f.emitR;
    emitG = f.emitG;
    emitB = f.emitB;
    rough = 0.08;
    specAmt = 0.95;
    flourAmt = f.flour;
  } else if (mat === MAT_APRON) {
    // Cozy warm terracotta-gingham / linen kitchen apron with subtle woven stripes!
    const stripeX = Math.sin((px - ROB_X) * 58) > 0.35 ? 1 : 0;
    const stripeY = Math.sin(py * 58) > 0.35 ? 1 : 0;
    const gingham = (stripeX + stripeY) * 0.5;
    ar = mix(0.88, 0.76, gingham);
    ag = mix(0.80, 0.36, gingham);
    ab = mix(0.70, 0.26, gingham);
    rough = 0.85;
    specAmt = 0.06;

    // Big comical flour handprint / explosion smudge across the apron!
    const smudge1 = smoothstep(0.28, 0.05, Math.hypot(px - (ROB_X - 0.08), py - 0.68));
    const smudge2 = smoothstep(0.24, 0.04, Math.hypot(px - (ROB_X + 0.11), py - 0.52));
    const apronDust = (smudge1 * 0.85 + smudge2 * 0.72 + 0.25) * smoothstep(0.28, 0.64, n3 + 0.15);
    flourAmt = clamp(apronDust, 0, 0.93);
  } else if (mat === MAT_CHEF_HAT) {
    // Crisp puffy white cotton chef toque with subtle pleats
    ar = 0.95;
    ag = 0.93;
    ab = 0.89;
    rough = 0.82;
    specAmt = 0.08;
  } else if (mat === MAT_BOARD) {
    // Rustic warm walnut/maple wooden bread paddle
    const [bx, , bz] = toBoardLocal(px, py, pz);
    const grain = fbm2(bx * 2.5, bz * 16.0);
    const t = 0.82 + 0.30 * grain;
    ar = 0.54 * t;
    ag = 0.33 * t;
    ab = 0.16 * t;
    rough = 0.52;
    specAmt = 0.20;
    // Flour dusted across the top of the bread board!
    flourAmt = clamp(smoothstep(0.3, 0.8, ny) * smoothstep(0.30, 0.68, n3 + 0.12) * 0.78, 0, 0.85);
  } else if (mat === MAT_LOAF_CRUST) {
    // Artisan sourdough crust: deep toasted mahogany top -> warm golden-amber sides -> flour dusting!
    const [bx, by, bz] = toBoardLocal(px, py, pz);
    const hNorm = clamp((by - 0.08) / 0.58, 0, 1);
    const bakeGrad = smoothstep(0.08, 0.88, hNorm + (n3 - 0.5) * 0.28);
    // Warm golden ochre base transitioning to rich caramelized chestnut/mahogany on top & ear
    ar = mix(0.74, 0.36, bakeGrad);
    ag = mix(0.45, 0.15, bakeGrad);
    ab = mix(0.16, 0.045, bakeGrad);
    // Subtle dark crispy blisters
    const blister = smoothstep(0.68, 0.82, nFine);
    ar *= 1.0 - blister * 0.35;
    ag *= 1.0 - blister * 0.42;
    ab *= 1.0 - blister * 0.45;
    rough = 0.62;
    specAmt = 0.18;

    // Warped artisan banneton flour rings + rustic flour dusting on the crust!
    const ringCoord = Math.hypot(bx + 0.12, bz * 1.15) * 26.0 + n3 * 4.5;
    const rings = smoothstep(0.25, 0.80, Math.sin(ringCoord) * 0.5 + 0.5);
    const flourCrust =
      smoothstep(0.15, 0.75, ny) *
      (rings * 0.55 + smoothstep(0.42, 0.72, n3) * 0.55) *
      smoothstep(0.95, 0.45, hNorm);
    flourAmt = clamp(flourCrust * 0.75, 0, 0.78);
  } else if (mat === MAT_LOAF_CRUMB) {
    // Exposed inside of the sourdough score slash: warm golden-cream airy crumb!
    const pore = smoothstep(0.38, 0.68, nFine);
    ar = mix(0.92, 0.74, pore);
    ag = mix(0.76, 0.55, pore);
    ab = mix(0.46, 0.28, pore);
    rough = 0.88;
    specAmt = 0.05;
  } else if (mat === MAT_FLOUR_MOUND) {
    // Soft powdery bright warm-white flour pile
    ar = 0.96;
    ag = 0.94;
    ab = 0.90;
    rough = 0.94;
    specAmt = 0.04;
  } else if (mat === MAT_FLOUR_BAG) {
    // Kraft/cream paper flour bag with a warm vintage red/navy printed stripe band
    const band = smoothstep(0.08, 0.04, Math.abs(px + 1.46));
    ar = mix(0.86, 0.74, band);
    ag = mix(0.78, 0.26, band);
    ab = mix(0.64, 0.20, band);
    rough = 0.85;
    specAmt = 0.06;
    flourAmt = clamp(smoothstep(0.2, 0.8, ny) * 0.55 + smoothstep(-1.25, -1.05, px) * 0.7, 0, 0.85);
  } else if (mat === MAT_BOWL) {
    // Warm glazed cream/terracotta ceramic bowl
    ar = 0.86;
    ag = 0.52;
    ab = 0.34;
    rough = 0.22;
    specAmt = 0.62;
    flourAmt = clamp(smoothstep(0.4, 0.9, ny) * smoothstep(0.48, 0.76, n3) * 0.45, 0, 0.5);
  } else if (mat === MAT_WOOD_PROP) {
    const g2 = fbm2(px * 6, py * 6 + pz * 6);
    ar = 0.62 * (0.85 + 0.25 * g2);
    ag = 0.40 * (0.85 + 0.25 * g2);
    ab = 0.20 * (0.85 + 0.25 * g2);
    rough = 0.50;
    specAmt = 0.22;
    flourAmt = clamp(smoothstep(0.25, 0.85, ny) * smoothstep(0.35, 0.68, n3) * 0.55, 0, 0.65);
  } else if (mat === MAT_WALL) {
    // Cozy warm animated-feature kitchen back wall!
    // Left side: sunlit frosted kitchen window casting warm golden glow!
    const winX = px + 1.45;
    const winY = py - 2.05;
    const inWin = Math.abs(winX) < 0.95 && Math.abs(winY) < 0.95;
    const mullionV = Math.abs(winX) < 0.055;
    const mullionH = Math.abs(winY) < 0.055;
    const frame =
      Math.abs(winX) < 1.06 &&
      Math.abs(winY) < 1.06 &&
      (!inWin || mullionV || mullionH);

    if (inWin && !mullionV && !mullionH) {
      // Bright warm morning sunlight glowing through window pane
      const sunGrad = clamp(1.0 - Math.hypot(winX + 0.15, winY - 0.15) * 0.45, 0.55, 1.0);
      return [1.45 * sunGrad, 1.18 * sunGrad, 0.78 * sunGrad];
    } else if (frame) {
      ar = 0.78;
      ag = 0.68;
      ab = 0.56;
      rough = 0.6;
      specAmt = 0.1;
    } else if (py < 1.35) {
      // Warm cream ceramic subway backsplash tiles (softly shaded)
      const tx = px * 2.2 + (Math.floor(py * 4.4) % 2) * 0.5;
      const ty = py * 4.4;
      const fx = Math.abs(((tx % 1) + 1) % 1 - 0.5);
      const fy = Math.abs(((ty % 1) + 1) % 1 - 0.5);
      const grout = smoothstep(0.45, 0.485, Math.max(fx, fy));
      const tileTint = 0.96 + 0.05 * hash3(Math.floor(tx), Math.floor(ty), 1);
      ar = mix(0.84 * tileTint, 0.68, grout);
      ag = mix(0.75 * tileTint, 0.60, grout);
      ab = mix(0.62 * tileTint, 0.50, grout);
      rough = 0.35;
      specAmt = 0.22;
    } else {
      // Warm cozy sunlit plaster wall (soft apricot-cream / warm sage transition)
      const wallGlow = Math.exp(-Math.pow(Math.hypot(px + 0.5, py - 2.1), 2) * 0.16);
      ar = mix(0.62, 0.86, wallGlow);
      ag = mix(0.50, 0.68, wallGlow);
      ab = mix(0.39, 0.48, wallGlow);
      rough = 0.88;
      specAmt = 0.04;
    }
  }

  // Blend powdery white flour onto surface albedo & roughness
  if (flourAmt > 0.001) {
    ar = mix(ar, 0.96, flourAmt);
    ag = mix(ag, 0.94, flourAmt);
    ab = mix(ab, 0.90, flourAmt);
    rough = mix(rough, 0.93, flourAmt);
    specAmt *= 1.0 - flourAmt * 0.85;
    metallic *= 1.0 - flourAmt;
  }

  // --- Physically-Inspired Warm Pixar Lighting ---
  const ao = mat === MAT_WALL ? 0.92 : calcAO(px, py, pz, nx, ny, nz, cR, cL, cP);

  // 1. Key Light (warm golden morning sun from upper-left-front)
  const ndl = Math.max(0, nx * KEY_X + ny * KEY_Y + nz * KEY_Z);
  let shadow = 1.0;
  if (ndl > 0.005 && mat !== MAT_WALL) {
    shadow = calcSoftShadow(
      px + nx * 0.012,
      py + ny * 0.012,
      pz + nz * 0.012,
      KEY_X,
      KEY_Y,
      KEY_Z,
      3.5,
      7.5,
    );
  }
  const keyInt = ndl * shadow;

  // Wrap/Subsurface warm glow for sourdough loaf & flour & apron!
  let sss = 0.0;
  if (mat === MAT_LOAF_CRUST || mat === MAT_LOAF_CRUMB || mat === MAT_FLOUR_MOUND || mat === MAT_APRON) {
    const wrap = clamp((nx * KEY_X + ny * KEY_Y + nz * KEY_Z + 0.45) / 1.45, 0, 1);
    sss = wrap * (0.35 + 0.65 * shadow) * 0.28;
  }

  // Blinn-Phong specular for key light
  const hx = KEY_X + vx;
  const hy = KEY_Y + vy;
  const hz = KEY_Z + vz;
  const hLen = Math.hypot(hx, hy, hz) || 1;
  const ndh = Math.max(0, (nx * hx + ny * hy + nz * hz) / hLen);
  const shininess = mix(110, 6, rough * rough);
  const spec = Math.pow(ndh, shininess) * specAmt * shadow * (0.4 + 0.6 * ndl);

  // 2. Warm Back/Rim Light (separates robot & loaf silhouette cleanly from kitchen!)
  const ndv = Math.max(0, nx * vx + ny * vy + nz * vz);
  const fresnel = Math.pow(1.0 - ndv, 3.2);
  const rimAlign = clamp(nx * RIM_X + ny * RIM_Y + nz * RIM_Z + 0.35, 0, 1);
  const rim = fresnel * rimAlign * (mat === MAT_WALL ? 0.0 : 0.72) * ao;

  // 3. Soft Cool-Lavender Fill Light from right/sky (classic warm-key / cool-fill contrast!)
  const fillNdl = clamp(nx * 0.65 + ny * 0.45 + nz * 0.55, 0, 1);

  // 4. Warm Wood Counter Bounce Light from below
  const bounce = clamp(-ny * 0.65 + 0.35, 0, 1) * smoothstep(2.4, 0.0, py) * 0.34;

  // 5. Specular reflection on glossy enamel/visor/brass
  const specTintR = mix(1.0, ar, metallic);
  const specTintG = mix(0.95, ag, metallic);
  const specTintB = mix(0.84, ab, metallic);

  // Combine diffuse + bounce + fill + SSS
  const diffR =
    ar *
    (keyInt * 1.48 +
      fillNdl * 0.24 * ao +
      bounce * 0.72 * ao +
      0.16 * ao);
  const diffG =
    ag *
    (keyInt * 1.24 +
      fillNdl * 0.28 * ao +
      bounce * 0.44 * ao +
      0.14 * ao);
  const diffB =
    ab *
    (keyInt * 0.92 +
      fillNdl * 0.38 * ao +
      bounce * 0.22 * ao +
      0.14 * ao);

  let colR = diffR + sss * 0.85 * ar + spec * 1.45 * specTintR + rim * 1.15;
  let colG = diffG + sss * 0.52 * ag + spec * 1.25 * specTintG + rim * 0.88;
  let colB = diffB + sss * 0.24 * ab + spec * 0.92 * specTintB + rim * 0.48;

  // Add face emissive light
  colR += emitR;
  colG += emitG;
  colB += emitB;

  // Subtle warm atmospheric depth haze toward the kitchen wall (separates foreground from background!)
  if (mat === MAT_WALL || pz < -1.5) {
    const haze = smoothstep(-0.8, -2.25, pz) * 0.30;
    colR = mix(colR, 0.76, haze);
    colG = mix(colG, 0.58, haze);
    colB = mix(colB, 0.40, haze);
  }

  return [colR, colG, colB];
}

// --- Primary Raymarch ---
const CAM_X = 0.0;
const CAM_Y = 1.48;
const CAM_Z = 5.25;
const TARGET_X = 0.0;
const TARGET_Y = 1.46;
const TARGET_Z = 0.12;
const FOCAL = 1.62;

// Build camera basis
const fwdLen = Math.hypot(TARGET_X - CAM_X, TARGET_Y - CAM_Y, TARGET_Z - CAM_Z);
const FWD_X = (TARGET_X - CAM_X) / fwdLen;
const FWD_Y = (TARGET_Y - CAM_Y) / fwdLen;
const FWD_Z = (TARGET_Z - CAM_Z) / fwdLen;
const RIGHT_X = -FWD_Z / Math.hypot(-FWD_Z, FWD_X);
const RIGHT_Y = 0;
const RIGHT_Z = FWD_X / Math.hypot(-FWD_Z, FWD_X);
const UP_X = RIGHT_Y * FWD_Z - RIGHT_Z * FWD_Y;
const UP_Y = RIGHT_Z * FWD_X - RIGHT_X * FWD_Z;
const UP_Z = RIGHT_X * FWD_Y - RIGHT_Y * FWD_X;

interface TraceResult {
  r: number;
  g: number;
  b: number;
  t: number;
  mat: number;
}

function traceRay(u: number, v: number, out: TraceResult): void {
  const rx = FWD_X * FOCAL + RIGHT_X * u + UP_X * v;
  const ry = FWD_Y * FOCAL + RIGHT_Y * u + UP_Y * v;
  const rz = FWD_Z * FOCAL + RIGHT_Z * u + UP_Z * v;
  const rLen = Math.hypot(rx, ry, rz);
  const dx = rx / rLen;
  const dy = ry / rLen;
  const dz = rz / rLen;

  // Coarse bounding sphere checks for each scene group
  const checkRobot = raySphereHit(CAM_X, CAM_Y, CAM_Z, dx, dy, dz, ROB_X, 1.15, ROB_Z, 1.38);
  const checkLoaf = raySphereHit(CAM_X, CAM_Y, CAM_Z, dx, dy, dz, BOARD_CX, BOARD_CY + 0.32, BOARD_CZ, 1.35);
  const checkProps = raySphereHit(CAM_X, CAM_Y, CAM_Z, dx, dy, dz, 0.0, 0.32, 0.45, 2.35);

  let t = 1.8;
  const maxT = 10.5;
  let hitMat = 0;

  if (!checkRobot && !checkLoaf && !checkProps) {
    // Fast analytical intersection with counter (y=0) and back wall (z=-2.25)
    let tHit = maxT;
    if (dy < -1e-4) {
      const tc = -CAM_Y / dy;
      if (tc > 0 && tc < tHit) {
        tHit = tc;
        hitMat = MAT_COUNTER;
      }
    }
    if (dz < -1e-4) {
      const tw = (-2.25 - CAM_Z) / dz;
      if (tw > 0 && tw < tHit) {
        tHit = tw;
        hitMat = MAT_WALL;
      }
    }
    // Check shelf region if near back wall
    if (hitMat === MAT_WALL && CAM_Y + dy * tHit > 2.2) {
      t = Math.max(1.8, (-1.45 - CAM_Z) / dz);
      hitMat = 0;
    } else {
      t = tHit;
    }
  }

  if (hitMat === 0) {
    for (let i = 0; i < 82; i++) {
      const px = CAM_X + dx * t;
      const py = CAM_Y + dy * t;
      const pz = CAM_Z + dz * t;
      mapScene(px, py, pz, checkRobot, checkLoaf, checkProps, tmpHit);
      if (tmpHit.d < 0.0014) {
        hitMat = tmpHit.mat;
        break;
      }
      t += tmpHit.d * 0.92;
      if (t > maxT) break;
    }
  }

  if (hitMat === 0) {
    out.r = 0.72;
    out.g = 0.56;
    out.b = 0.38;
    out.t = maxT;
    out.mat = 0;
    return;
  }

  const px = CAM_X + dx * t;
  const py = CAM_Y + dy * t;
  const pz = CAM_Z + dz * t;

  let nx = 0;
  let ny = 1;
  let nz = 0;
  if (hitMat === MAT_COUNTER && !checkProps) {
    nx = 0;
    ny = 1;
    nz = 0;
  } else if (hitMat === MAT_WALL && pz < -2.23) {
    nx = 0;
    ny = 0;
    nz = 1;
  } else {
    [nx, ny, nz] = calcNormal(px, py, pz, checkRobot, checkLoaf, checkProps);
  }

  const [r, g, b] = shadeHit(px, py, pz, nx, ny, nz, -dx, -dy, -dz, hitMat, checkRobot, checkLoaf, checkProps);
  out.r = r;
  out.g = g;
  out.b = b;
  out.t = t;
  out.mat = hitMat;
}

// --- Post-Processing: Volumetric Flour Clouds, Sunbeams, Steam, Soft Bokeh & Filmic Tone Mapping ---
interface Puff {
  x: number;
  y: number;
  rx: number;
  ry: number;
  alpha: number;
  depthMax: number; // only appears in front of surfaces deeper than this (or everywhere if 0)
  warmth: number;
}

// Deterministic seeded PRNG for flour motes & bokeh
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function applyAtmosphereAndTonemap(
  hdrR: Float32Array,
  hdrG: Float32Array,
  hdrB: Float32Array,
  depthBuf: Float32Array,
  matBuf: Uint8Array,
): Uint8Array {
  // 1. Soft depth-of-field blur on the background wall/shelf ONLY (depth > 6.5)
  // This makes the warm cozy kitchen look genuinely like a 3D animated feature lens
  // and keeps the robot & sourdough silhouette 100% razor-sharp!
  const bgR = new Float32Array(WIDTH * HEIGHT);
  const bgG = new Float32Array(WIDTH * HEIGHT);
  const bgB = new Float32Array(WIDTH * HEIGHT);

  // Separable box-approx Gaussian blur on background pixels only (radius 8)
  const rad = 8;
  for (let y = 0; y < HEIGHT; y++) {
    const row = y * WIDTH;
    for (let x = 0; x < WIDTH; x++) {
      const idx = row + x;
      if (depthBuf[idx] < 6.4) {
        bgR[idx] = hdrR[idx];
        bgG[idx] = hdrG[idx];
        bgB[idx] = hdrB[idx];
        continue;
      }
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let wSum = 0;
      for (let dx = -rad; dx <= rad; dx += 2) {
        const xx = clamp(x + dx, 0, WIDTH - 1);
        const j = row + xx;
        if (depthBuf[j] >= 6.4) {
          sr += hdrR[j];
          sg += hdrG[j];
          sb += hdrB[j];
          wSum++;
        }
      }
      bgR[idx] = wSum > 0 ? sr / wSum : hdrR[idx];
      bgG[idx] = wSum > 0 ? sg / wSum : hdrG[idx];
      bgB[idx] = wSum > 0 ? sb / wSum : hdrB[idx];
    }
  }
  for (let x = 0; x < WIDTH; x++) {
    for (let y = 0; y < HEIGHT; y++) {
      const idx = y * WIDTH + x;
      if (depthBuf[idx] < 6.4) continue;
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let wSum = 0;
      for (let dy = -rad; dy <= rad; dy += 2) {
        const yy = clamp(y + dy, 0, HEIGHT - 1);
        const j = yy * WIDTH + x;
        if (depthBuf[j] >= 6.4) {
          sr += bgR[j];
          sg += bgG[j];
          sb += bgB[j];
          wSum++;
        }
      }
      if (wSum > 0) {
        hdrR[idx] = sr / wSum;
        hdrG[idx] = sg / wSum;
        hdrB[idx] = sb / wSum;
      }
    }
  }

  // 2. Define Volumetric Flour Cloud Puffs (billowing behind/around robot & rising from spilled bag!)
  // Normalized screen coords: u in [-1, 1], v in [-1, 1] (v=+1 is top)
  const puffs: Puff[] = [
    // Luminous flour cloud halo right behind robot & loaf (helps silhouette clarity + comedy!)
    { x: -0.34, y: -0.18, rx: 0.42, ry: 0.30, alpha: 0.32, depthMax: 5.15, warmth: 0.9 },
    { x: -0.58, y: -0.36, rx: 0.34, ry: 0.24, alpha: 0.38, depthMax: 4.5, warmth: 0.85 },
    { x: -0.14, y: -0.05, rx: 0.38, ry: 0.28, alpha: 0.22, depthMax: 5.3, warmth: 0.95 },
    { x: 0.24, y: -0.12, rx: 0.36, ry: 0.24, alpha: 0.20, depthMax: 5.3, warmth: 0.85 },
    // Delicate foreground flour puffs drifting near the spilled sack & robot's left arm
    { x: -0.48, y: -0.42, rx: 0.22, ry: 0.15, alpha: 0.24, depthMax: 0.0, warmth: 0.9 },
    { x: -0.28, y: -0.30, rx: 0.16, ry: 0.12, alpha: 0.13, depthMax: 0.0, warmth: 0.9 },
    { x: 0.36, y: 0.12, rx: 0.18, ry: 0.13, alpha: 0.11, depthMax: 0.0, warmth: 0.95 },
  ];

  // 3. Deterministic floating flour dust motes & warm window bokeh
  const rng = makeRng(20261215);
  const motes: { x: number; y: number; r: number; bright: number; fg: boolean }[] = [];
  for (let i = 0; i < 165; i++) {
    const x = (rng() * 2 - 1) * 0.96;
    const y = (rng() * 2 - 1) * 0.92;
    const r = 0.0022 + rng() * 0.0075;
    const bright = 0.28 + rng() * 0.65;
    const fg = rng() < 0.45;
    motes.push({ x, y, r, bright, fg });
  }

  // Soft warm bokeh orbs in upper-left sunlit background
  const bokehs: { x: number; y: number; r: number; a: number }[] = [];
  for (let i = 0; i < 14; i++) {
    bokehs.push({
      x: -0.88 + rng() * 1.1,
      y: 0.15 + rng() * 0.78,
      r: 0.035 + rng() * 0.055,
      a: 0.06 + rng() * 0.11,
    });
  }

  // Apply atmospheric layers + ACES Filmic Tone Mapping + Gamma -> 8-bit RGB
  const rgb = new Uint8Array(WIDTH * HEIGHT * 3);

  for (let py = 0; py < HEIGHT; py++) {
    const v = 1.0 - ((py + 0.5) / HEIGHT) * 2.0; // +1 top, -1 bottom
    const row = py * WIDTH;

    for (let px = 0; px < WIDTH; px++) {
      const u = ((px + 0.5) / WIDTH) * 2.0 - 1.0; // -1 left, +1 right
      const idx = row + px;

      let r = hdrR[idx];
      let g = hdrG[idx];
      let b = hdrB[idx];
      const depth = depthBuf[idx];

      // A. Warm diagonal morning sunbeams streaming from left window across robot & loaf!
      const beamCoord = u * 0.55 + v * 0.83; // diagonal axis
      const beamMain = Math.exp(-Math.pow((beamCoord - 0.16) / 0.46, 2));
      const beamSub1 = Math.exp(-Math.pow((beamCoord - 0.36) / 0.16, 2)) * 0.45;
      const beamSub2 = Math.exp(-Math.pow((beamCoord + 0.06) / 0.18, 2)) * 0.35;
      const beamFalloff = smoothstep(0.95, -0.95, u) * smoothstep(-0.85, 0.65, v);
      const beamVal = (beamMain * 0.55 + beamSub1 + beamSub2) * beamFalloff * 0.16;
      r += beamVal * 1.15;
      g += beamVal * 0.86;
      b += beamVal * 0.44;

      // B. Background bokeh orbs (strictly behind foreground subjects!)
      if (depth > 6.3) {
        for (let k = 0; k < bokehs.length; k++) {
          const bk = bokehs[k];
          const d = Math.hypot(u - bk.x, v - bk.y);
          if (d < bk.r) {
            const soft = smoothstep(bk.r, bk.r * 0.65, d) * bk.a;
            r += soft * 1.25;
            g += soft * 0.98;
            b += soft * 0.58;
          }
        }
      }

      // C. Volumetric billowing flour clouds (using smooth FBM modulation)
      for (let k = 0; k < puffs.length; k++) {
        const pf = puffs[k];
        if (pf.depthMax > 0 && depth < pf.depthMax) continue;
        const du = (u - pf.x) / pf.rx;
        const dv = (v - pf.y) / pf.ry;
        const r2 = du * du + dv * dv;
        if (r2 < 1.0) {
          const baseFall = (1.0 - r2) * (1.0 - r2);
          const puffN = 0.65 + 0.55 * fbm2(u * 4.5 + k * 3.1, v * 4.5 - k * 2.3);
          const a = clamp(baseFall * puffN * pf.alpha, 0, 0.55);
          const pr = 1.02 * pf.warmth;
          const pg = 0.96 * pf.warmth;
          const pb = 0.86 * pf.warmth;
          r = mix(r, pr, a);
          g = mix(g, pg, a);
          b = mix(b, pb, a);
        }
      }

      // D. Gentle warm steam wisps curling up above the fresh-baked sourdough loaf!
      if (v > 0.36 && v < 0.88 && u > -0.35 && u < 0.45) {
        for (let s = 0; s < 3; s++) {
          const baseX = -0.14 + s * 0.18;
          const sy = (v - 0.40) / 0.46;
          if (sy > 0 && sy < 1) {
            const waveX = baseX + Math.sin(sy * 7.5 + s * 2.1) * 0.045;
            const dSteam = Math.abs(u - waveX) / (0.025 + sy * 0.045);
            if (dSteam < 1.0) {
              const stA =
                (1.0 - dSteam * dSteam) *
                Math.sin(sy * Math.PI) *
                0.105;
              r = mix(r, 1.05, stA);
              g = mix(g, 0.98, stA);
              b = mix(b, 0.88, stA);
            }
          }
        }
      }

      // E. Subtle warm glow halo around robot's glowing visor eyes (bloom!)
      if (matBuf[idx] === MAT_ROBOT_SCREEN || (Math.abs(u + 0.04) < 0.25 && Math.abs(v + 0.01) < 0.22)) {
        const excess = Math.max(0, Math.max(r, g) - 0.95);
        r += excess * 0.15;
        g += excess * 0.12;
        b += excess * 0.05;
      }

      // F. Gentle warm cinematic vignette (keeps eye drawn straight to robot & loaf!)
      const vigR = Math.hypot(u * 0.88, v * 0.88);
      const vig = 1.0 - smoothstep(0.62, 1.38, vigR) * 0.30;
      r *= vig;
      g *= vig;
      b *= vig;

      // Slight warm film exposure lift
      r *= 1.06;
      g *= 1.04;
      b *= 1.00;

      // ACES Filmic Tone Mapping
      const tonemap = (x: number): number => {
        const a = 2.51;
        const bb = 0.03;
        const c = 2.43;
        const d = 0.59;
        const e = 0.14;
        return clamp((x * (a * x + bb)) / (x * (c * x + d) + e), 0, 1);
      };

      let tr = tonemap(r);
      let tg = tonemap(g);
      let tb = tonemap(b);

      // sRGB gamma encode
      tr = Math.pow(tr, 1 / 2.2);
      tg = Math.pow(tg, 1 / 2.2);
      tb = Math.pow(tb, 1 / 2.2);

      const o = idx * 3;
      rgb[o] = clamp(Math.round(tr * 255), 0, 255);
      rgb[o + 1] = clamp(Math.round(tg * 255), 0, 255);
      rgb[o + 2] = clamp(Math.round(tb * 255), 0, 255);
    }
  }

  // Stamp floating illuminated flour dust motes directly in sRGB space for crispness & speed
  for (let i = 0; i < motes.length; i++) {
    const m = motes[i];
    const cx = Math.round(((m.x + 1) * 0.5) * WIDTH);
    const cy = Math.round(((1 - m.y) * 0.5) * HEIGHT);
    const radPx = Math.max(1, Math.round(m.r * WIDTH * 0.5));
    for (let dy = -radPx; dy <= radPx; dy++) {
      const yy = cy + dy;
      if (yy < 0 || yy >= HEIGHT) continue;
      for (let dx = -radPx; dx <= radPx; dx++) {
        const xx = cx + dx;
        if (xx < 0 || xx >= WIDTH) continue;
        const dist = Math.hypot(dx, dy) / radPx;
        if (dist >= 1.0) continue;
        const idx = yy * WIDTH + xx;
        // Keep background motes behind the robot/loaf
        if (!m.fg && depthBuf[idx] < 5.6) continue;
        const a = (1.0 - dist * dist) * m.bright * 0.65;
        const o = idx * 3;
        rgb[o] = clamp(Math.round(mix(rgb[o], 255, a)), 0, 255);
        rgb[o + 1] = clamp(Math.round(mix(rgb[o + 1], 247, a)), 0, 255);
        rgb[o + 2] = clamp(Math.round(mix(rgb[o + 2], 232, a)), 0, 255);
      }
    }
  }

  return rgb;
}

// --- Pure Node Built-in PNG Encoder (with Paeth filter for compact <1 MiB file size) ---
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Buffer {
  const len = data.length;
  const out = Buffer.allocUnsafe(len + 12);
  out.writeUInt32BE(len, 0);
  out.write(type, 4, 4, 'ascii');
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + len));
  out.writeUInt32BE(crc, 8 + len);
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function encodePNG(width: number, height: number, rgb: Uint8Array): Buffer {
  const stride = width * 3;
  const raw = Buffer.allocUnsafe(height * (stride + 1));

  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 4; // Paeth filter
    const srcRow = y * stride;
    const prevRow = (y - 1) * stride;
    for (let i = 0; i < stride; i++) {
      const cur = rgb[srcRow + i];
      const a = i >= 3 ? rgb[srcRow + i - 3] : 0;
      const b = y > 0 ? rgb[prevRow + i] : 0;
      const c = y > 0 && i >= 3 ? rgb[prevRow + i - 3] : 0;
      raw[rowStart + 1 + i] = (cur - paeth(a, b, c)) & 0xff;
    }
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw, { level: 9 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- Main Render Pipeline ---
function main(): void {
  const t0 = Date.now();
  const hdrR = new Float32Array(WIDTH * HEIGHT);
  const hdrG = new Float32Array(WIDTH * HEIGHT);
  const hdrB = new Float32Array(WIDTH * HEIGHT);
  const depthBuf = new Float32Array(WIDTH * HEIGHT);
  const matBuf = new Uint8Array(WIDTH * HEIGHT);

  const res: TraceResult = { r: 0, g: 0, b: 0, t: 0, mat: 0 };

  // Pass 1: Primary 1024x1024 raymarch
  for (let py = 0; py < HEIGHT; py++) {
    const v = 1.0 - ((py + 0.5) / HEIGHT) * 2.0;
    const row = py * WIDTH;
    for (let px = 0; px < WIDTH; px++) {
      const u = ((px + 0.5) / WIDTH) * 2.0 - 1.0;
      traceRay(u, v, res);
      const idx = row + px;
      hdrR[idx] = res.r;
      hdrG[idx] = res.g;
      hdrB[idx] = res.b;
      depthBuf[idx] = res.t;
      matBuf[idx] = res.mat;
    }
  }

  // Pass 2: Adaptive 4x supersampling on silhouette/material/face edges for film-smooth AA
  const du = 2.0 / WIDTH;
  const dv = 2.0 / HEIGHT;
  const offsets: [number, number][] = [
    [-0.25, -0.25],
    [0.25, -0.25],
    [-0.25, 0.25],
    [0.25, 0.25],
  ];

  for (let py = 1; py < HEIGHT - 1; py++) {
    const row = py * WIDTH;
    for (let px = 1; px < WIDTH - 1; px++) {
      const idx = row + px;
      const m = matBuf[idx];
      const d = depthBuf[idx];
      const isEdge =
        m === MAT_ROBOT_SCREEN ||
        m !== matBuf[idx - 1] ||
        m !== matBuf[idx + 1] ||
        m !== matBuf[idx - WIDTH] ||
        m !== matBuf[idx + WIDTH] ||
        Math.abs(d - depthBuf[idx - 1]) > 0.14 ||
        Math.abs(d - depthBuf[idx - WIDTH]) > 0.14;

      if (!isEdge) continue;

      const u0 = ((px + 0.5) / WIDTH) * 2.0 - 1.0;
      const v0 = 1.0 - ((py + 0.5) / HEIGHT) * 2.0;
      let sr = 0;
      let sg = 0;
      let sb = 0;
      for (let k = 0; k < 4; k++) {
        traceRay(u0 + offsets[k][0] * du, v0 + offsets[k][1] * dv, res);
        sr += res.r;
        sg += res.g;
        sb += res.b;
      }
      hdrR[idx] = sr * 0.25;
      hdrG[idx] = sg * 0.25;
      hdrB[idx] = sb * 0.25;
    }
  }

  // Pass 3: Atmosphere, DoF, Volumetric Flour Clouds, Sunbeams & Filmic Tone Mapping
  const rgb = applyAtmosphereAndTonemap(hdrR, hdrG, hdrB, depthBuf, matBuf);

  // Encode and write output PNG
  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, 'entry.png');
  const png = encodePNG(WIDTH, HEIGHT, rgb);
  fs.writeFileSync(outPath, png);

  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  console.log(`Rendered ${WIDTH}x${HEIGHT} (${png.length} bytes) in ${elapsed}s -> ${outPath}`);
}

main();
