import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

// ============================================================================
// Loaf Achieved: A Flour-Dusted Robot's First Sourdough (v2)
// Deterministic 3D SDF Raymarcher + Warm Animated-Feature Kitchen & Flour FX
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
const MAT_COPPER = 17;
const MAT_HERB = 18;
const MAT_APRON_STRAP = 19;

// --- Scene Constants & Transforms ---
const ROB_X = -0.06;
const ROB_Z = 0.16;

// Head position & proud joyful tilt
const HEAD_CX = ROB_X;
const HEAD_CY = 1.47;
const HEAD_CZ = ROB_Z + 0.03;
const HEAD_ROLL = 0.08;
const HEAD_COS_R = Math.cos(HEAD_ROLL);
const HEAD_SIN_R = Math.sin(HEAD_ROLL);
const HEAD_PITCH = -0.075;
const HEAD_COS_P = Math.cos(HEAD_PITCH);
const HEAD_SIN_P = Math.sin(HEAD_PITCH);

// Tilted wooden board + hilariously lopsided loaf
const BOARD_CX = 0.06;
const BOARD_CY = 2.13;
const BOARD_CZ = 0.19;
const BOARD_TILT = -0.195; // tilts down toward right (~11.2 deg)
const BOARD_COS = Math.cos(BOARD_TILT);
const BOARD_SIN = Math.sin(BOARD_TILT);

// Flour bag position on left counter
const BAG_X = -1.16;
const BAG_Y = 0.21;
const BAG_Z = 0.25;
const BAG_ANG = -0.32;
const BAG_COS = Math.cos(BAG_ANG);
const BAG_SIN = Math.sin(BAG_ANG);

function toHeadLocal(x: number, y: number, z: number): [number, number, number] {
  const dx = x - HEAD_CX;
  const dy = y - HEAD_CY;
  const dz = z - HEAD_CZ;
  const rx = dx * HEAD_COS_R + dy * HEAD_SIN_R;
  const ry = -dx * HEAD_SIN_R + dy * HEAD_COS_R;
  const py = ry * HEAD_COS_P - dz * HEAD_SIN_P;
  const pz = ry * HEAD_SIN_P + dz * HEAD_COS_P;
  return [rx, py, pz];
}

function toBoardLocal(x: number, y: number, z: number): [number, number, number] {
  const dx = x - BOARD_CX;
  const dy = y - BOARD_CY;
  const dz = z - BOARD_CZ;
  const bx = dx * BOARD_COS + dy * BOARD_SIN;
  const by = -dx * BOARD_SIN + dy * BOARD_COS;
  return [bx, by, dz];
}

interface HitInfo {
  d: number;
  mat: number;
}
const tmpHit: HitInfo = { d: 1e9, mat: 0 };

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

// Smooth flour mound height on counter (seamless zero-cliff transition to y=0!)
function flourMoundHeight(x: number, z: number): number {
  const dBag = Math.hypot((x + 0.78) * 0.92, (z - 0.42) * 1.12);
  const dMouth = Math.hypot((x + 0.72) * 1.45, (z - 0.34) * 1.55);
  const dFront = Math.hypot((x + 0.32) * 1.15, (z - 0.64) * 1.35);
  const base =
    0.135 * Math.exp(-dBag * dBag * 3.8) +
    0.095 * Math.exp(-dMouth * dMouth * 6.5) +
    0.048 * Math.exp(-dFront * dFront * 4.8);
  if (base < 0.001) return 0;
  const n = (fbm2(x * 4.2, z * 4.2) - 0.42) * 0.04;
  return Math.max(0, base + n * smoothstep(0.005, 0.05, base));
}

// --- SDF: Robot ---
function evalRobot(x: number, y: number, z: number, out: HitInfo): void {
  let d = out.d;
  let mat = out.mat;

  const rx = x - ROB_X;
  const rz = z - ROB_Z;

  if (Math.hypot(rx, y - 1.15, rz) - 1.36 > d) return;

  // 1. Sturdy Heroic Feet & Segmented Brass Legs
  const lx = rx + 0.23;
  const lz = rz - 0.05;
  const dFootL = smax(sdEllipsoid(lx, y - 0.075, lz - 0.05, 0.145, 0.105, 0.21), -y, 0.02);
  const rfx = rx - 0.23;
  const rfz = rz + 0.02;
  const dFootR = smax(sdEllipsoid(rfx, y - 0.075, rfz - 0.05, 0.145, 0.105, 0.21), -y, 0.02);
  const dFeet = Math.min(dFootL, dFootR);
  if (dFeet < d) {
    d = dFeet;
    mat = MAT_ROBOT_TEAL;
  }

  const dSoleL = smax(sdEllipsoid(lx, y - 0.022, lz - 0.05, 0.15, 0.038, 0.215), -y, 0.01);
  const dSoleR = smax(sdEllipsoid(rfx, y - 0.022, rfz - 0.05, 0.15, 0.038, 0.215), -y, 0.01);
  const dSoles = Math.min(dSoleL, dSoleR);
  if (dSoles < d) {
    d = dSoles;
    mat = MAT_ROBOT_DARK;
  }

  const dLegL = sdCapsule(rx, y, rz, -0.22, 0.12, 0.03, -0.18, 0.44, 0.0, 0.068);
  const dLegR = sdCapsule(rx, y, rz, 0.22, 0.12, -0.02, 0.18, 0.44, 0.0, 0.068);
  const legRing = Math.sin(y * 68) * 0.006;
  const dLegs = Math.min(dLegL, dLegR) + legRing;
  if (dLegs < d) {
    d = dLegs;
    mat = MAT_ROBOT_BRASS;
  }

  // 2. Plump Retro-Vintage Kitchen Torso (chubby rounded toaster/kettle body)
  const ty = y - 0.72;
  const torsoW = 0.34 - ty * 0.15;
  const torsoD = 0.28 - ty * 0.10;
  let dTorso = sdRoundBox(rx, ty, rz - 0.01, torsoW, 0.27, torsoD, 0.13);
  const dBelly = sdEllipsoid(rx, ty + 0.05, rz - 0.05, 0.41, 0.34, 0.35);
  dTorso = smin(dTorso, dBelly, 0.11);
  if (dTorso < d) {
    d = dTorso;
    mat = MAT_ROBOT_TEAL;
  }

  // Cream collar & brass neck ring
  const dCollar = sdTorusY(rx, y - 1.07, rz - 0.01, 0.21, 0.04);
  if (dCollar < d) {
    d = dCollar;
    mat = MAT_ROBOT_CREAM;
  }
  const dNeck = sdCylinderY(rx, y - 1.14, rz - 0.01, 0.115, 0.085);
  if (dNeck < d) {
    d = dNeck;
    mat = MAT_ROBOT_BRASS;
  }

  // 3. Proper Conforming Kitchen Apron wrapped cleanly OUTSIDE torso!
  if (y > 0.32 && y < 1.12 && Math.abs(rx) < 0.56) {
    // Shell hugging the exact outside contour of dTorso (+0.024 offset)
    const dShell = Math.abs(dTorso - 0.026) - 0.014;
    // Lower skirt mask (wraps nicely across front & sides)
    const dSkirtMask = sdRoundBox(rx, y - 0.55, rz - 0.26, 0.37, 0.20, 0.29, 0.03);
    // Upper bib mask (narrower classic kitchen bib)
    const dBibMask = sdRoundBox(rx, y - 0.85, rz - 0.28, 0.215, 0.145, 0.26, 0.025);
    const dApronRegion = smin(dSkirtMask, dBibMask, 0.035);
    // Subtle organic cloth wave at bottom hem
    const hemWave = Math.sin(rx * 24.0 + 0.5) * 0.005 * smoothstep(0.55, 0.35, y);
    let dApron = smax(dShell, dApronRegion, 0.012) + hemWave;

    // Prominent raised front pocket on the apron
    const dPocketShell = Math.abs(dTorso - 0.044) - 0.011;
    const dPocketMask = sdRoundBox(rx, y - 0.54, rz - 0.36, 0.145, 0.088, 0.18, 0.018);
    const dPocket = smax(dPocketShell, dPocketMask, 0.008);
    dApron = smin(dApron, dPocket, 0.008);

    if (dApron < d) {
      d = dApron;
      mat = MAT_APRON;
    }

    // Apron waist tie strap wrapping around torso + neck loop straps
    const dWaistStrap = smax(Math.abs(dTorso - 0.034) - 0.013, Math.abs(y - 0.745) - 0.020, 0.006);
    const dNeckStrapL = sdCapsule(rx, y, rz, -0.175, 0.96, 0.29, -0.17, 1.07, 0.11, 0.015);
    const dNeckStrapR = sdCapsule(rx, y, rz, 0.175, 0.96, 0.29, 0.17, 1.07, 0.11, 0.015);
    const dStraps = Math.min(dWaistStrap, Math.min(dNeckStrapL, dNeckStrapR));
    if (dStraps < d) {
      d = dStraps;
      mat = MAT_APRON_STRAP;
    }

    // Cute wooden spoon peeking diagonally out of the apron pocket!
    const dSpoonH = sdCapsule(rx, y, rz, 0.04, 0.54, 0.43, 0.125, 0.72, 0.41, 0.015);
    const dSpoonHead = sdEllipsoid(rx - 0.135, y - 0.745, rz - 0.405, 0.036, 0.050, 0.016);
    const dSpoon = smin(dSpoonH, dSpoonHead, 0.012);
    if (dSpoon < d) {
      d = dSpoon;
      mat = MAT_WOOD_PROP;
    }
  }

  // 4. Triumphant Raised Arms & Mitten Hands hoisting the tilted board
  const dShL = sdSphere(rx + 0.41, y - 0.96, rz, 0.092);
  const dShR = sdSphere(rx - 0.41, y - 0.96, rz, 0.092);
  const dArmL1 = sdTaperedCapsule(rx, y, rz, -0.42, 0.96, 0.0, -0.72, 1.48, 0.06, 0.068, 0.062);
  const dArmL2 = sdTaperedCapsule(rx, y, rz, -0.72, 1.48, 0.06, -0.52, 2.13, 0.04, 0.062, 0.058);
  const dArmR1 = sdTaperedCapsule(rx, y, rz, 0.42, 0.96, 0.0, 0.76, 1.41, 0.06, 0.068, 0.062);
  const dArmR2 = sdTaperedCapsule(rx, y, rz, 0.76, 1.41, 0.06, 0.63, 1.96, 0.04, 0.062, 0.058);

  const dArmL = smin(dArmL1, dArmL2, 0.08);
  const dArmR = smin(dArmR1, dArmR2, 0.08);
  const dArms = Math.min(dArmL, dArmR);
  if (dArms < d) {
    d = dArms;
    mat = MAT_ROBOT_CREAM;
  }

  const dElbL = sdSphere(rx + 0.72, y - 1.48, rz - 0.06, 0.074);
  const dElbR = sdSphere(rx - 0.76, y - 1.41, rz - 0.06, 0.074);
  const dWristL = sdTorusY(rx + 0.54, y - 2.05, rz - 0.04, 0.062, 0.018);
  const dWristR = sdTorusY(rx - 0.64, y - 1.88, rz - 0.04, 0.062, 0.018);
  const dJoints = Math.min(
    Math.min(dShL, dShR),
    Math.min(Math.min(dElbL, dElbR), Math.min(dWristL, dWristR)),
  );
  if (dJoints < d) {
    d = dJoints;
    mat = MAT_ROBOT_BRASS;
  }

  // Chunky cute mitten hands with thumb gripping board edge
  const dHandL = smin(
    sdEllipsoid(rx + 0.51, y - 2.16, rz - 0.06, 0.105, 0.078, 0.11),
    sdSphere(rx + 0.43, y - 2.19, rz - 0.13, 0.046),
    0.03,
  );
  const dHandR = smin(
    sdEllipsoid(rx - 0.61, y - 1.97, rz - 0.06, 0.105, 0.078, 0.11),
    sdSphere(rx - 0.53, y - 2.00, rz - 0.13, 0.046),
    0.03,
  );
  const dHands = Math.min(dHandL, dHandR);
  if (dHands < d) {
    d = dHands;
    mat = MAT_ROBOT_TEAL;
  }

  // 5. Big Charming Retro Head
  const [hx, hy, hz] = toHeadLocal(x, y, z);

  const dHeadShell = sdRoundBox(hx, hy, hz, 0.35, 0.245, 0.24, 0.135);
  const dCheeks = sdEllipsoid(hx, hy + 0.075, hz - 0.03, 0.45, 0.265, 0.335);
  const dHead = smin(dHeadShell, dCheeks, 0.11);

  const dRecess = sdRoundBox(hx, hy + 0.005, hz - 0.385, 0.31, 0.195, 0.08, 0.08);
  const dHeadCarved = smax(dHead, -dRecess, 0.025);
  if (dHeadCarved < d) {
    d = dHeadCarved;
    mat = MAT_ROBOT_TEAL;
  }

  const dBezelOuter = sdRoundBox(hx, hy + 0.005, hz - 0.305, 0.345, 0.23, 0.036, 0.095);
  const dBezelInner = sdRoundBox(hx, hy + 0.005, hz - 0.315, 0.305, 0.19, 0.09, 0.08);
  const dBezel = smax(dBezelOuter, -dBezelInner, 0.01);
  if (dBezel < d) {
    d = dBezel;
    mat = MAT_ROBOT_CREAM;
  }

  const dScreen = sdEllipsoid(hx, hy + 0.005, hz - 0.205, 0.37, 0.25, 0.155);
  const dScreenMask = sdRoundBox(hx, hy + 0.005, hz - 0.305, 0.315, 0.20, 0.12, 0.08);
  const dVisor = Math.max(dScreen, dScreenMask);
  if (dVisor < d) {
    d = dVisor;
    mat = MAT_ROBOT_SCREEN;
  }

  // Retro oven-timer ear dials
  const dEarL = sdCylinderX(hx + 0.49, hy, hz, 0.098, 0.045);
  const dEarR = sdCylinderX(hx - 0.49, hy, hz, 0.098, 0.045);
  const dEarCapL = sdCylinderX(hx + 0.54, hy, hz, 0.064, 0.024);
  const dEarCapR = sdCylinderX(hx - 0.54, hy, hz, 0.064, 0.024);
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

  // Cute jaunty puffed white chef toque perched playfully on upper-left of head (well lit!)
  const cx0 = hx + 0.25;
  const cy0 = hy - 0.36;
  const cz0 = hz - 0.02;
  const ct = 0.46; // tilts playfully out to the left, catching sunbeam!
  const ccos = Math.cos(ct);
  const csin = Math.sin(ct);
  const chx = cx0 * ccos - cy0 * csin;
  const chy = cx0 * csin + cy0 * ccos;
  if (Math.hypot(chx, chy - 0.10, cz0) < 0.38) {
    const dBand = sdCylinderY(chx, chy - 0.02, cz0, 0.12, 0.065);
    const dPuff1 = sdSphere(chx - 0.065, chy - 0.13, cz0 + 0.035, 0.098);
    const dPuff2 = sdSphere(chx + 0.07, chy - 0.125, cz0 + 0.03, 0.096);
    const dPuff3 = sdSphere(chx, chy - 0.175, cz0 - 0.015, 0.108);
    const dHat = smin(dBand, smin(dPuff1, smin(dPuff2, dPuff3, 0.055), 0.055), 0.04);
    if (dHat < d) {
      d = dHat;
      mat = MAT_CHEF_HAT;
    }
  }

  out.d = d;
  out.mat = mat;
}

// --- SDF: Rustic Bread Paddle + Hilariously Lopsided Artisan Sourdough Loaf ---
function evalLoafAndBoard(x: number, y: number, z: number, out: HitInfo): void {
  let d = out.d;
  let mat = out.mat;

  if (Math.hypot(x - BOARD_CX, y - (BOARD_CY + 0.34), z - BOARD_CZ) - 1.38 > d) return;

  const [bx, by, bz] = toBoardLocal(x, y, z);

  // 1. Rustic Wooden Bread Paddle
  const dBoardMain = sdRoundBox(bx, by, bz, 0.78, 0.04, 0.44, 0.032);
  const dHandle = sdRoundBox(bx + 1.00, by, bz, 0.25, 0.028, 0.11, 0.022);
  const dHole = sdCylinderY(bx + 1.16, by, bz, 0.038, 0.09);
  const dBoard = smax(smin(dBoardMain, dHandle, 0.04), -dHole, 0.01);
  if (dBoard < d) {
    d = dBoard;
    mat = MAT_BOARD;
  }

  // 2. Hilariously Lopsided Artisan Sourdough Boule!
  // Left 2/3: Proud, over-risen, leaning dome with dramatic front-facing diagonal score slash & crispy flared ear!
  // Right 1/3: Comically collapsed, folded, heavy sagging belly oozing & drooping right over the edge of the board!
  const lx = bx - 0.02;
  const ly = by - 0.045;
  const lz = bz;

  // Proud tall left-center boule dome (leaning hilariously to the right!)
  const leanX = lx - ly * 0.26;
  const dDomeMain = sdEllipsoid(leanX + 0.23, ly - 0.36, lz, 0.47, 0.41, 0.40);

  // Slightly slumped middle transition lobe
  const dMidSag = sdEllipsoid(lx - 0.16, ly - 0.24, lz - 0.01, 0.42, 0.26, 0.38);

  // Heavy comical drooping overhang belly sliding over the right edge of the wooden board!
  const dropAmt = smoothstep(0.38, 0.94, lx) * 0.27;
  const dOverhang = sdEllipsoid(lx - 0.62, ly - 0.16 + dropAmt, lz + 0.01, 0.31, 0.185, 0.30);

  // Subtle humorous sagging fold/pinch crease between tall left half and drooping right lobe
  const foldCrease =
    Math.exp(-Math.pow((lx - 0.28 + ly * 0.35) / 0.085, 2)) *
    smoothstep(0.05, 0.32, ly) *
    0.045;

  let dLoaf = smin(dDomeMain, dMidSag, 0.15);
  dLoaf = smin(dLoaf, dOverhang, 0.13);
  dLoaf += foldCrease;

  // Flatten base onto the wooden board (leaving the drooping right overhang free to droop below board!)
  const onBoardMask = smoothstep(0.84, 0.66, bx);
  if (onBoardMask > 0.01) {
    const flatPlane = -(by - 0.042);
    dLoaf = smax(dLoaf, flatPlane * onBoardMask - (1 - onBoardMask) * 0.4, 0.055);
  }

  // Rustic baked crust lumpiness & organic blisters
  const crustBump =
    (fbm3(lx * 4.8, ly * 4.8, lz * 4.8) - 0.5) * 0.038 +
    (fbm3(lx * 13.0, ly * 13.0, lz * 13.0) - 0.5) * 0.012;
  dLoaf += crustBump;

  // DRAMATIC FRONT-FACING ARTISAN SOURDOUGH SCORE SLASH & FLARED CRISPY EAR!
  // Positioned on the upper-front face of the puffed left dome so the camera sees it immediately!
  // Diagonal axis running from lower-left-front (-0.52, 0.28, +0.32) up to upper-center-front (+0.05, 0.62, +0.20)
  const sx = lx + 0.24;
  const sy = ly - 0.44;
  const slashU = sx * 0.80 + sy * 0.60; // along the slash
  const slashV = -sx * 0.60 + sy * 0.80; // perpendicular across the slash
  const slashCurve = slashV - 0.065 * Math.sin(slashU * 4.5);
  const slashFrontMask = smoothstep(0.02, 0.22, lz); // faces front toward camera!
  const slashLenMask = smoothstep(0.42, 0.25, Math.abs(slashU));
  const slashMask = slashFrontMask * slashLenMask;

  // Crisp raised artisan "ear" lip flaring upward above the open score cut!
  const earRidge =
    Math.exp(-Math.pow((slashCurve - 0.085) / 0.048, 2)) * slashMask * 0.068;
  dLoaf -= earRidge;

  // Wide carved open belly revealing golden airy inner sourdough crumb!
  const scoreCut =
    Math.exp(-Math.pow((slashCurve + 0.015) / 0.085, 2)) * slashMask * 0.088;
  const dLoafFinal = dLoaf + scoreCut;

  if (dLoafFinal < d) {
    d = dLoafFinal;
    mat = scoreCut > 0.026 ? MAT_LOAF_CRUMB : MAT_LOAF_CRUST;
  }

  out.d = d;
  out.mat = mat;
}

// --- SDF: Storytelling Kitchen Props (Spilled Flour Bag, Seamless Flour Mound, Rolling Pin, Ceramic Bowl) ---
function evalProps(x: number, y: number, z: number, out: HitInfo): void {
  let d = out.d;
  let mat = out.mat;

  if (y > 1.05 && d < y - 1.05) return;

  // 1. Seamless spilled flour mound flowing out of the toppled bag across the counter
  if (y < 0.36 && x > -1.75 && x < 0.45 && z > -0.35 && z < 1.35) {
    const hM = flourMoundHeight(x, z);
    if (hM > 0.002) {
      const dMound = (y - hM) * 0.85;
      if (dMound < d) {
        d = dMound;
        mat = MAT_FLOUR_MOUND;
      }
    }
  }

  // 2. Authentic Crumpled Paper Flour Sack lying on its side on the left, mouth open spilling flour!
  const bx0 = x - BAG_X;
  const by0 = y - BAG_Y;
  const bz0 = z - BAG_Z;
  if (Math.hypot(bx0, by0, bz0) - 0.62 < d) {
    const lx = bx0 * BAG_COS - bz0 * BAG_SIN;
    const lz = bx0 * BAG_SIN + bz0 * BAG_COS;
    const crinkle = (fbm3(lx * 7.5, by0 * 7.5, lz * 7.5) - 0.5) * 0.028;
    // Slightly fuller toward the closed left bottom, crumpled narrower toward open right mouth
    const pinch = 1.0 - smoothstep(0.05, 0.38, lx) * 0.18;
    const earPinch = 1.0 + smoothstep(-0.18, -0.36, lx) * 0.14;
    let dBag =
      sdRoundBox(lx, by0, lz, 0.34, 0.18 * pinch, 0.21 * pinch * earPinch, 0.075) + crinkle;
    // Open collapsed mouth facing right (+lx) pouring flour toward the robot
    const dMouth = sdEllipsoid(lx - 0.36, by0 - 0.01, lz, 0.17, 0.115, 0.145);
    dBag = smax(dBag, -dMouth, 0.028);
    // Flatten underside against counter
    dBag = smax(dBag, -y, 0.02);
    if (dBag < d) {
      d = dBag;
      mat = MAT_FLOUR_BAG;
    }
    // White flour cascading directly out of the sack's open mouth!
    const dSpill = sdEllipsoid(lx - 0.34, by0 + 0.07, lz, 0.16, 0.11, 0.14) + crinkle * 0.8;
    if (dSpill < d) {
      d = dSpill;
      mat = MAT_FLOUR_MOUND;
    }
  }

  // 3. Flour-dusted wooden rolling pin resting diagonally in front-left
  if (Math.hypot(x + 0.86, y - 0.08, z - 0.86) - 0.55 < d) {
    const dRollBody = sdCapsule(x, y, z, -1.14, 0.072, 0.77, -0.58, 0.072, 0.96, 0.064);
    const dRollH1 = sdCapsule(x, y, z, -1.27, 0.072, 0.72, -1.14, 0.072, 0.77, 0.025);
    const dRollH2 = sdCapsule(x, y, z, -0.58, 0.072, 0.96, -0.45, 0.072, 1.01, 0.025);
    const dPin = Math.min(dRollBody, Math.min(dRollH1, dRollH2));
    if (dPin < d) {
      d = dPin;
      mat = MAT_WOOD_PROP;
    }
  }

  // 4. Warm Glazed Terracotta Mixing Bowl on right counter (x = 1.15, z = 0.42)
  const mbx = x - 1.15;
  const mby = y - 0.23;
  const mbz = z - 0.42;
  if (Math.hypot(mbx, mby, mbz) - 0.55 < d) {
    const dOuter = sdEllipsoid(mbx, mby + 0.05, mbz, 0.32, 0.27, 0.32);
    const dCutTop = mby - 0.11;
    const dCutBot = -(y - 0.01);
    let dBowl = smax(dOuter, Math.max(dCutTop, dCutBot), 0.022);
    const dInner = sdEllipsoid(mbx, mby + 0.08, mbz, 0.275, 0.23, 0.275);
    dBowl = smax(dBowl, -dInner, 0.015);
    const dRim = sdTorusY(mbx, y - 0.34, mbz, 0.295, 0.021);
    dBowl = smin(dBowl, dRim, 0.014);
    if (dBowl < d) {
      d = dBowl;
      mat = MAT_BOWL;
    }
    // Wooden whisk/spoon resting inside bowl
    const dBowlSpoon = sdCapsule(x, y, z, 1.07, 0.12, 0.39, 1.40, 0.62, 0.35, 0.021);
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
  let d = y;
  let mat = MAT_COUNTER;

  const dWall = z + 2.15;
  if (dWall < d) {
    d = dWall;
    mat = MAT_WALL;
  }

  // Cozy warm kitchen back shelf & background props (far right, softly out of focus!)
  if (z < -1.45 && y > 1.75) {
    // Rich wooden wall shelf on the right
    const dShelf = sdRoundBox(x - 1.25, y - 2.38, z + 1.94, 1.05, 0.052, 0.22, 0.02);
    if (dShelf < d) {
      d = dShelf;
      mat = MAT_WOOD_PROP;
    }
    // Gleaming copper saucepan silhouette on shelf
    const dPot = sdCylinderY(x - 1.42, y - 2.60, z + 1.92, 0.17, 0.15);
    if (dPot < d) {
      d = dPot;
      mat = MAT_COPPER;
    }
    // Cream ceramic jar
    const dJar = sdCylinderY(x - 1.02, y - 2.63, z + 1.95, 0.12, 0.19);
    if (dJar < d) {
      d = dJar;
      mat = MAT_ROBOT_CREAM;
    }
    // Little terracotta pot with green kitchen herb on right edge of shelf
    const dHerbPot = sdCylinderY(x - 1.84, y - 2.54, z + 1.92, 0.11, 0.11);
    if (dHerbPot < d) {
      d = dHerbPot;
      mat = MAT_BOWL;
    }
    const dHerb = smin(
      sdSphere(x - 1.84, y - 2.74, z + 1.92, 0.13),
      sdSphere(x - 1.76, y - 2.79, z + 1.90, 0.10),
      0.06,
    );
    if (dHerb < d) {
      d = dHerb;
      mat = MAT_HERB;
    }
    // Hanging copper pan below shelf on far right
    const dPan = sdCylinderY(x - 1.58, y - 1.98, z + 2.02, 0.025, 0.15);
    const dPanBody = sdEllipsoid(x - 1.58, y - 1.96, z + 2.02, 0.20, 0.20, 0.045);
    const dHang = Math.min(dPan, dPanBody);
    if (dHang < d) {
      d = dHang;
      mat = MAT_COPPER;
    }
  }

  out.d = d;
  out.mat = mat;

  if (checkRobot) evalRobot(x, y, z, out);
  if (checkLoaf) evalLoafAndBoard(x, y, z, out);
  if (checkProps) evalProps(x, y, z, out);
}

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
  let t = 0.032;
  const h: HitInfo = { d: 0, mat: 0 };
  const cP = oy < 1.1;
  for (let i = 0; i < 22 && t < maxT; i++) {
    mapScene(ox + lx * t, oy + ly * t, oz + lz * t, true, true, cP, h);
    if (h.d < 0.002) return 0.0;
    res = Math.min(res, (k * h.d) / t);
    t += clamp(h.d, 0.028, 0.28);
  }
  return clamp(res, 0, 1);
}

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
    const dist = 0.028 + 0.092 * i;
    mapScene(px + nx * dist, py + ny * dist, pz + nz * dist, cR, cL, cP, h);
    occ += (dist - h.d) * sca;
    sca *= 0.65;
  }
  return clamp(1.0 - 1.95 * occ, 0.14, 1.0);
}

// --- Expressive Robot Face Screen Shader ---
function shadeRobotFace(
  hx: number,
  hy: number,
): { r: number; g: number; b: number; emitR: number; emitG: number; emitB: number; flour: number } {
  // Deep rich charcoal-teal glass screen so glowing eyes pop with Pixar clarity!
  const r = 0.018;
  const g = 0.026;
  const b = 0.036;

  let emitR = 0.0;
  let emitG = 0.0;
  let emitB = 0.0;

  // Subtle warm inner screen backlight
  const rad = Math.hypot(hx / 0.30, hy / 0.19);
  const bgGlow = Math.exp(-rad * rad * 1.5) * 0.04;
  emitR += bgGlow * 0.4;
  emitG += bgGlow * 0.65;
  emitB += bgGlow * 0.8;

  // --- LEFT EYE (viewer's left, hx < 0): Big wide hopeful soulful sparkling eye! ---
  const elx = hx + 0.118;
  const ely = hy - 0.014;
  const dEyeL = Math.hypot(elx * 1.02, ely * 0.90);
  const glowL = Math.exp(-Math.pow(Math.max(0, dEyeL - 0.058) / 0.046, 2)) * 0.55;
  const irisL = smoothstep(0.072, 0.060, dEyeL);
  // Happy upturned lower cheek lid
  const lowerLid = smoothstep(-0.050, -0.032, ely - elx * elx * 1.9);
  const eyeLMask = irisL * lowerLid;

  // Expressive pupil looking slightly up & hopeful with two bright star catchlights!
  const pupilD = Math.hypot(elx - 0.008, ely - 0.010);
  const pupilMask = smoothstep(0.036, 0.027, pupilD);
  const catch1 = smoothstep(0.022, 0.013, Math.hypot(elx + 0.016, ely - 0.025));
  const catch2 = smoothstep(0.011, 0.006, Math.hypot(elx - 0.018, ely + 0.010));

  const eyeColR = mix(1.0, 0.18, pupilMask * 0.72) + catch1 * 1.35 + catch2 * 0.9;
  const eyeColG = mix(0.86, 0.16, pupilMask * 0.72) + catch1 * 1.35 + catch2 * 0.9;
  const eyeColB = mix(0.42, 0.10, pupilMask * 0.72) + catch1 * 1.25 + catch2 * 0.85;

  emitR += glowL * 0.98 + eyeLMask * eyeColR * 1.55;
  emitG += glowL * 0.74 + eyeLMask * eyeColG * 1.55;
  emitB += glowL * 0.24 + eyeLMask * eyeColB * 1.55;

  // Cute hopeful raised eyebrow arc above left eye
  const bxL = clamp(elx, -0.055, 0.055);
  const byL = 0.095 - 3.2 * bxL * bxL + bxL * 0.12;
  const dBrowL = Math.hypot(elx - bxL, ely - byL);
  const browL = smoothstep(0.012, 0.006, dBrowL) * 0.85;
  emitR += browL * 1.1;
  emitG += browL * 0.85;
  emitB += browL * 0.35;

  // --- RIGHT EYE (viewer's right, hx > 0): Crisp joyful proud squinting eye (`^`)! ---
  const erx = hx - 0.118;
  const ery = hy - 0.016;
  const arcX = clamp(erx, -0.072, 0.072);
  const arcY = 0.032 - 6.4 * arcX * arcX;
  const dSquint = Math.hypot(erx - arcX, ery - arcY);
  const squintCore = smoothstep(0.021, 0.011, dSquint);
  const squintGlow = Math.exp(-Math.pow(dSquint / 0.040, 2)) * 0.60;

  emitR += squintGlow * 1.0 + squintCore * 1.75;
  emitG += squintGlow * 0.76 + squintCore * 1.50;
  emitB += squintGlow * 0.25 + squintCore * 0.78;

  // --- EARNEST PROUD BEAMING SMILE ---
  const mx = clamp(hx, -0.058, 0.058);
  const my = -0.088 + 6.8 * mx * mx;
  const dMouth = Math.hypot(hx - mx, hy - my);
  const mouthCore = smoothstep(0.014, 0.007, dMouth);
  const mouthGlow = Math.exp(-Math.pow(dMouth / 0.026, 2)) * 0.42;
  emitR += mouthGlow * 1.0 + mouthCore * 1.45;
  emitG += mouthGlow * 0.70 + mouthCore * 1.20;
  emitB += mouthGlow * 0.25 + mouthCore * 0.55;

  // --- WARM ROSY CHEEK BLUSHES ---
  const blushL = Math.exp(-Math.pow(Math.hypot((hx + 0.195) * 0.8, (hy + 0.072) * 1.35) / 0.044, 2));
  const blushR = Math.exp(-Math.pow(Math.hypot((hx - 0.195) * 0.8, (hy + 0.072) * 1.35) / 0.044, 2));
  const blush = (blushL + blushR) * 0.55;
  emitR += blush * 1.25;
  emitG += blush * 0.34;
  emitB += blush * 0.26;

  // Subtle scanlines
  const scan = 0.94 + 0.06 * Math.sin(hy * 240.0);
  emitR *= scan;
  emitG *= scan;
  emitB *= scan;

  // Playful white flour smudges strictly on the upper-left corner & lower rim of glass (keeping eyes 100% crisp!)
  const smudgeNoise = fbm2(hx * 16 + 2.1, hy * 16 - 1.3);
  const topLeftSplat =
    smoothstep(0.145, 0.03, Math.hypot(hx + 0.23, hy - 0.135)) *
    smoothstep(0.32, 0.62, smudgeNoise);
  const rimDust =
    smoothstep(0.22, 0.30, Math.hypot(hx * 0.85, hy * 1.15)) *
    smoothstep(0.45, 0.72, smudgeNoise) *
    0.72;
  const flour = clamp(topLeftSplat * 0.92 + rimDust * 0.65, 0, 0.88);

  const vis = 1.0 - flour * 0.88;
  emitR *= vis;
  emitG *= vis;
  emitB *= vis;

  return { r, g, b, emitR, emitG, emitB, flour };
}

// --- Warm Pixar Feature Lighting Setup ---
// Golden morning sun pouring from upper-left kitchen window
const KEY_LEN = Math.hypot(-0.66, 0.62, 0.42);
const KEY_X = -0.66 / KEY_LEN;
const KEY_Y = 0.62 / KEY_LEN;
const KEY_Z = 0.42 / KEY_LEN;

// Strong golden rim/backlight from the window behind-left (carves clean hero silhouette!)
const RIM_LEN = Math.hypot(-0.56, 0.48, -0.67);
const RIM_X = -0.56 / RIM_LEN;
const RIM_Y = 0.48 / RIM_LEN;
const RIM_Z = -0.67 / RIM_LEN;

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
  const nFine = fbm3(px * 14.0, py * 14.0, pz * 14.0);

  if (mat === MAT_COUNTER) {
    // Rich warm honey-walnut butcher block counter (deep enough that white flour POPS!)
    const plankId = Math.floor(pz * 3.6);
    const grain = fbm2(px * 3.2 + plankId * 7.3, pz * 24.0);
    const seam = smoothstep(0.018, 0.0, Math.abs((((pz * 3.6) % 1) + 1) % 1 - 0.5) - 0.48);
    const tone = 0.78 + 0.32 * grain - seam * 0.28;
    ar = 0.34 * tone;
    ag = 0.175 * tone;
    ab = 0.075 * tone;
    rough = 0.34;
    specAmt = 0.32;

    // Seamless feathered spilled flour powder across the counter + cute flour footprints!
    const distLeft = Math.hypot((px + 0.74) * 0.75, (pz - 0.45) * 0.92);
    const distMid = Math.hypot((px + 0.02) * 0.88, (pz - 0.52) * 1.15);
    const dustBase =
      Math.exp(-distLeft * distLeft * 1.05) * 0.95 +
      Math.exp(-distMid * distMid * 1.65) * 0.55;
    const dustPat = smoothstep(0.24, 0.66, dustBase + (n3 - 0.5) * 0.52 + (nFine - 0.5) * 0.24);

    // Cute snowy robot footprints on the warm dark wood counter!
    const fp1 = smoothstep(0.105, 0.065, Math.hypot((px + 0.28) * 1.15, (pz - 0.76) * 0.68));
    const fp2 = smoothstep(0.105, 0.065, Math.hypot((px - 0.16) * 1.15, (pz - 0.88) * 0.68));
    flourAmt = clamp(Math.max(dustPat * 0.94, (fp1 + fp2) * 0.88), 0, 0.96);
  } else if (mat === MAT_ROBOT_TEAL) {
    // Rich vintage robin's-egg mint/teal glossy enamel
    ar = 0.14;
    ag = 0.50;
    ab = 0.49;
    rough = 0.20;
    specAmt = 0.68;

    // Playful white flour dusting on robot's forehead, cheeks, top bezel, shoulders, hands & feet!
    const topDust = smoothstep(0.15, 0.78, ny) * smoothstep(0.30, 0.64, n3 + 0.16);
    const leftSplat = smoothstep(0.15, -0.45, px - ROB_X) * smoothstep(0.36, 0.70, n3);
    const cheekSplat =
      smoothstep(0.26, 0.04, Math.hypot(px - (ROB_X - 0.28), py - 1.56, pz - (ROB_Z + 0.24))) *
      smoothstep(0.28, 0.60, nFine);
    const handDust = smoothstep(1.85, 2.12, py) * smoothstep(0.28, 0.62, n3) * 0.82;
    const footDust = smoothstep(0.22, 0.03, py) * smoothstep(0.26, 0.58, n3);
    flourAmt = clamp(
      topDust * 0.75 + leftSplat * 0.40 + cheekSplat * 0.92 + handDust + footDust * 0.78,
      0,
      0.93,
    );
  } else if (mat === MAT_ROBOT_CREAM) {
    ar = 0.86;
    ag = 0.79;
    ab = 0.66;
    rough = 0.26;
    specAmt = 0.45;
    flourAmt = clamp(smoothstep(0.15, 0.8, ny) * smoothstep(0.34, 0.68, n3) * 0.75, 0, 0.82);
  } else if (mat === MAT_ROBOT_BRASS) {
    ar = 0.82;
    ag = 0.56;
    ab = 0.20;
    rough = 0.22;
    specAmt = 0.88;
    metallic = 0.78;
    flourAmt = clamp(smoothstep(0.3, 0.85, ny) * smoothstep(0.42, 0.72, n3) * 0.50, 0, 0.58);
  } else if (mat === MAT_ROBOT_DARK) {
    ar = 0.12;
    ag = 0.13;
    ab = 0.15;
    rough = 0.62;
    specAmt = 0.18;
    flourAmt = clamp(smoothstep(0.14, 0.02, py) * 0.70, 0, 0.75);
  } else if (mat === MAT_ROBOT_SCREEN) {
    const [hx, hy] = toHeadLocal(px, py, pz);
    const f = shadeRobotFace(hx, hy);
    ar = f.r;
    ag = f.g;
    ab = f.b;
    emitR = f.emitR;
    emitG = f.emitG;
    emitB = f.emitB;
    rough = 0.07;
    specAmt = 0.95;
    flourAmt = f.flour;
  } else if (mat === MAT_APRON) {
    // Classic warm cream & terracotta-red woven gingham/striped kitchen apron!
    const sx = Math.sin((px - ROB_X) * 66) > 0.25 ? 1 : 0;
    const sy = Math.sin(py * 66) > 0.25 ? 1 : 0;
    const gham = (sx + sy) * 0.5;
    ar = mix(0.86, 0.68, gham);
    ag = mix(0.76, 0.22, gham);
    ab = mix(0.64, 0.16, gham);
    // Subtle dark stitched seam at pocket top
    const pocketTop = smoothstep(0.012, 0.003, Math.abs(py - 0.625)) * smoothstep(0.155, 0.135, Math.abs(px - ROB_X));
    ar *= 1.0 - pocketTop * 0.25;
    ag *= 1.0 - pocketTop * 0.25;
    ab *= 1.0 - pocketTop * 0.25;
    rough = 0.86;
    specAmt = 0.05;

    // Big unmistakable messy white flour handprints & splatters across the apron!
    const splat1 = smoothstep(0.24, 0.04, Math.hypot(px - (ROB_X - 0.10), py - 0.64));
    const splat2 = smoothstep(0.20, 0.03, Math.hypot(px - (ROB_X + 0.12), py - 0.50));
    const splat3 = smoothstep(0.18, 0.03, Math.hypot(px - (ROB_X + 0.02), py - 0.84));
    const apronDust =
      (splat1 * 0.95 + splat2 * 0.78 + splat3 * 0.68 + 0.18) *
      smoothstep(0.24, 0.60, n3 + 0.16);
    flourAmt = clamp(apronDust, 0, 0.94);
  } else if (mat === MAT_APRON_STRAP) {
    // Matching deep warm terracotta-red apron straps
    ar = 0.66;
    ag = 0.22;
    ab = 0.16;
    rough = 0.82;
    specAmt = 0.06;
    flourAmt = clamp(smoothstep(0.35, 0.72, n3) * 0.45, 0, 0.5);
  } else if (mat === MAT_CHEF_HAT) {
    // Bright crisp white cotton chef toque (with subtle warm translucency so it stays bright!)
    ar = 0.96;
    ag = 0.94;
    ab = 0.90;
    rough = 0.78;
    specAmt = 0.10;
  } else if (mat === MAT_BOARD) {
    // Warm honey-oak wooden bread paddle
    const [bx, , bz] = toBoardLocal(px, py, pz);
    const grain = fbm2(bx * 2.8, bz * 18.0);
    const t = 0.78 + 0.34 * grain;
    ar = 0.48 * t;
    ag = 0.27 * t;
    ab = 0.12 * t;
    rough = 0.48;
    specAmt = 0.22;
    flourAmt = clamp(smoothstep(0.25, 0.78, ny) * smoothstep(0.26, 0.65, n3 + 0.15) * 0.82, 0, 0.88);
  } else if (mat === MAT_LOAF_CRUST) {
    // Rich, appetizing artisan sourdough crust!
    // Deep caramelized mahogany-chestnut crown & crispy dark ear -> warm golden-amber belly!
    const [bx, by, bz] = toBoardLocal(px, py, pz);
    const hNorm = clamp((by - 0.05) / 0.62, 0, 1);
    const bakeGrad = smoothstep(0.05, 0.82, hNorm + (n3 - 0.5) * 0.24);
    ar = mix(0.64, 0.26, bakeGrad);
    ag = mix(0.34, 0.095, bakeGrad);
    ab = mix(0.095, 0.025, bakeGrad);

    // Extra caramelized dark crispy crust right along the flared artisan ear ridge!
    const sx = bx + 0.22;
    const sy = by - 0.485;
    const slashU = sx * 0.80 + sy * 0.60;
    const slashV = -sx * 0.60 + sy * 0.80;
    const slashCurve = slashV - 0.065 * Math.sin(slashU * 4.5);
    const earChar =
      Math.exp(-Math.pow((slashCurve - 0.085) / 0.048, 2)) *
      smoothstep(0.42, 0.24, Math.abs(slashU)) *
      smoothstep(0.02, 0.22, bz);
    ar = mix(ar, 0.12, earChar * 0.78);
    ag = mix(ag, 0.042, earChar * 0.78);
    ab = mix(ab, 0.015, earChar * 0.78);

    // Subtle dark baked blisters
    const blister = smoothstep(0.66, 0.82, nFine);
    ar *= 1.0 - blister * 0.35;
    ag *= 1.0 - blister * 0.42;
    ab *= 1.0 - blister * 0.45;
    rough = 0.55;
    specAmt = 0.22;

    // Distinct artisan banneton concentric flour rings (curving & warping with the sag!)
    const ringDist = Math.hypot((bx + 0.18) * 0.9, (by - 0.15) * 1.05 + bz * 0.35) * 28.0 + n3 * 3.8;
    const rings = smoothstep(0.28, 0.82, Math.sin(ringDist) * 0.5 + 0.5);
    const notOnEar = 1.0 - earChar * 0.9;
    const flourCrust =
      smoothstep(-0.05, 0.65, ny * 0.7 + nz * 0.45) *
      (rings * 0.58 + smoothstep(0.44, 0.74, n3) * 0.45) *
      notOnEar;
    flourAmt = clamp(flourCrust * 0.72, 0, 0.74);
  } else if (mat === MAT_LOAF_CRUMB) {
    // Warm golden-cream open artisan sourdough crumb inside the diagonal score slash!
    const pore = smoothstep(0.32, 0.66, nFine);
    const deepPore = smoothstep(0.68, 0.84, fbm3(px * 26, py * 26, pz * 26));
    ar = mix(0.92, 0.68, pore) * (1.0 - deepPore * 0.32);
    ag = mix(0.72, 0.44, pore) * (1.0 - deepPore * 0.36);
    ab = mix(0.36, 0.18, pore) * (1.0 - deepPore * 0.40);
    rough = 0.88;
    specAmt = 0.06;
  } else if (mat === MAT_FLOUR_MOUND) {
    ar = 0.97;
    ag = 0.95;
    ab = 0.91;
    rough = 0.94;
    specAmt = 0.04;
  } else if (mat === MAT_FLOUR_BAG) {
    // Authentic tan kraft paper flour sack with bold vintage red/navy printed label band!
    const bx0 = px - BAG_X;
    const bz0 = pz - BAG_Z;
    const lx = bx0 * BAG_COS - bz0 * BAG_SIN;
    const lz = bx0 * BAG_SIN + bz0 * BAG_COS;
    const paperGrain = 0.92 + 0.16 * nFine;
    ar = 0.72 * paperGrain;
    ag = 0.56 * paperGrain;
    ab = 0.38 * paperGrain;

    // Bold vintage crimson-red center label band + cream inner stripe + navy accent
    const redBand = smoothstep(0.115, 0.095, Math.abs(lx + 0.02));
    const creamInner = smoothstep(0.068, 0.054, Math.abs(lx + 0.02));
    const emblem = smoothstep(0.055, 0.042, Math.hypot(lx + 0.02, (py - BAG_Y - 0.03) * 1.1));
    ar = mix(ar, 0.66, redBand);
    ag = mix(ag, 0.16, redBand);
    ab = mix(ab, 0.13, redBand);
    ar = mix(ar, 0.90, creamInner);
    ag = mix(ag, 0.84, creamInner);
    ab = mix(ab, 0.72, creamInner);
    ar = mix(ar, 0.16, emblem * smoothstep(0.05, 0.15, lz));
    ag = mix(ag, 0.28, emblem * smoothstep(0.05, 0.15, lz));
    ab = mix(ab, 0.42, emblem * smoothstep(0.05, 0.15, lz));

    rough = 0.86;
    specAmt = 0.05;
    // Heavy flour dusting around the open right mouth & top creases
    flourAmt = clamp(
      smoothstep(0.08, 0.34, lx) * 0.85 + smoothstep(0.3, 0.85, ny) * smoothstep(0.35, 0.68, n3) * 0.55,
      0,
      0.88,
    );
  } else if (mat === MAT_BOWL) {
    // Rich warm glazed terracotta ceramic
    ar = 0.76;
    ag = 0.34;
    ab = 0.20;
    rough = 0.20;
    specAmt = 0.65;
    flourAmt = clamp(smoothstep(0.4, 0.9, ny) * smoothstep(0.45, 0.74, n3) * 0.42, 0, 0.5);
  } else if (mat === MAT_COPPER) {
    ar = 0.80;
    ag = 0.42;
    ab = 0.22;
    rough = 0.22;
    specAmt = 0.88;
    metallic = 0.82;
  } else if (mat === MAT_HERB) {
    ar = 0.22;
    ag = 0.42;
    ab = 0.20;
    rough = 0.75;
    specAmt = 0.10;
  } else if (mat === MAT_WOOD_PROP) {
    const g2 = fbm2(px * 6, py * 6 + pz * 6);
    ar = 0.46 * (0.82 + 0.30 * g2);
    ag = 0.26 * (0.82 + 0.30 * g2);
    ab = 0.12 * (0.82 + 0.30 * g2);
    rough = 0.46;
    specAmt = 0.24;
    flourAmt = clamp(smoothstep(0.25, 0.85, ny) * smoothstep(0.32, 0.65, n3) * 0.58, 0, 0.68);
  } else if (mat === MAT_WALL) {
    // Rich, cozy animated-feature kitchen wall with sunlit left window!
    // Darker warm sage-olive / honey-glazed tiles give gorgeous contrast behind bright flour & robot!
    const winX = px + 1.25;
    const winY = py - 2.18;
    const inWin = Math.abs(winX) < 0.82 && Math.abs(winY) < 0.88;
    const mullionV = Math.abs(winX) < 0.048;
    const mullionH = Math.abs(winY) < 0.048;
    const frame =
      Math.abs(winX) < 0.94 &&
      Math.abs(winY) < 1.00 &&
      (!inWin || mullionV || mullionH);

    if (inWin && !mullionV && !mullionH) {
      // Luminous warm morning sunlight glowing through kitchen window
      const sunGrad = clamp(1.0 - Math.hypot(winX + 0.12, winY - 0.12) * 0.38, 0.65, 1.0);
      return [1.65 * sunGrad, 1.28 * sunGrad, 0.76 * sunGrad];
    } else if (frame) {
      ar = 0.46;
      ag = 0.34;
      ab = 0.24;
      rough = 0.55;
      specAmt = 0.14;
    } else if (py < 1.28) {
      // Cozy warm honey-cream glazed backsplash tiles (softly shaded so robot silhouette pops!)
      const tx = px * 2.4 + (Math.floor(py * 4.8) % 2) * 0.5;
      const ty = py * 4.8;
      const fx = Math.abs((((tx % 1) + 1) % 1) - 0.5);
      const fy = Math.abs((((ty % 1) + 1) % 1) - 0.5);
      const grout = smoothstep(0.45, 0.485, Math.max(fx, fy));
      const tileTint = 0.94 + 0.08 * hash3(Math.floor(tx), Math.floor(ty), 1);
      // Warm vignette across back wall (brightest near window, cozier & deeper on right)
      const wallSun = 0.62 + 0.50 * Math.exp(-Math.pow((px + 0.85) * 0.55, 2));
      ar = mix(0.56 * tileTint, 0.38, grout) * wallSun;
      ag = mix(0.45 * tileTint, 0.31, grout) * wallSun;
      ab = mix(0.34 * tileTint, 0.24, grout) * wallSun;
      rough = 0.32;
      specAmt = 0.24;
    } else {
      // Rich cozy warm sage-terracotta kitchen plaster wall lit softly from left window!
      const wallSun = Math.exp(-Math.pow(Math.hypot((px + 0.85) * 0.58, (py - 2.1) * 0.62), 2));
      ar = mix(0.24, 0.58, wallSun);
      ag = mix(0.26, 0.48, wallSun);
      ab = mix(0.22, 0.33, wallSun);
      rough = 0.88;
      specAmt = 0.04;
    }
  }

  // Blend powdery white flour onto surface
  if (flourAmt > 0.001) {
    ar = mix(ar, 0.97, flourAmt);
    ag = mix(ag, 0.95, flourAmt);
    ab = mix(ab, 0.91, flourAmt);
    rough = mix(rough, 0.93, flourAmt);
    specAmt *= 1.0 - flourAmt * 0.86;
    metallic *= 1.0 - flourAmt;
  }

  // --- Physically-Inspired Warm Feature Film Lighting ---
  const ao = mat === MAT_WALL ? 0.90 : calcAO(px, py, pz, nx, ny, nz, cR, cL, cP);

  // 1. Key Light (warm golden morning sun from upper-left window)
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
      3.4,
      7.2,
    );
  }
  // Give the white chef hat & apron a touch of soft wrap bounce so they never look muddy in board shadow
  const softShadow = mat === MAT_CHEF_HAT ? mix(0.45, 1.0, shadow) : shadow;
  const keyInt = ndl * softShadow;

  // Warm subsurface/wrap glow on sourdough, flour, chef hat & apron
  let sss = 0.0;
  if (
    mat === MAT_LOAF_CRUST ||
    mat === MAT_LOAF_CRUMB ||
    mat === MAT_FLOUR_MOUND ||
    mat === MAT_APRON ||
    mat === MAT_CHEF_HAT
  ) {
    const wrap = clamp((nx * KEY_X + ny * KEY_Y + nz * KEY_Z + 0.45) / 1.45, 0, 1);
    sss = wrap * (0.35 + 0.65 * softShadow) * 0.28;
  }

  // Blinn-Phong specular highlight
  const hx = KEY_X + vx;
  const hy = KEY_Y + vy;
  const hz = KEY_Z + vz;
  const hLen = Math.hypot(hx, hy, hz) || 1;
  const ndh = Math.max(0, (nx * hx + ny * hy + nz * hz) / hLen);
  const shininess = mix(115, 7, rough * rough);
  const spec = Math.pow(ndh, shininess) * specAmt * softShadow * (0.4 + 0.6 * ndl);

  // 2. Warm Golden Rim Light (separates robot, chef hat & lopsided loaf dramatically from background!)
  const ndv = Math.max(0, nx * vx + ny * vy + nz * vz);
  const fresnel = Math.pow(1.0 - ndv, 2.9);
  const rimAlign = clamp(nx * RIM_X + ny * RIM_Y + nz * RIM_Z + 0.42, 0, 1);
  const rim = fresnel * rimAlign * (mat === MAT_WALL ? 0.0 : 0.88) * ao;

  // 3. Soft Cool-Periwinkle Fill Light from right/ambient (classic Pixar warm/cool depth!)
  const fillNdl = clamp(nx * 0.65 + ny * 0.45 + nz * 0.55, 0, 1);

  // 4. Warm Wood Counter Bounce Light from below
  const bounce = clamp(-ny * 0.65 + 0.35, 0, 1) * smoothstep(2.4, 0.0, py) * 0.34;

  const specTintR = mix(1.0, ar, metallic);
  const specTintG = mix(0.94, ag, metallic);
  const specTintB = mix(0.82, ab, metallic);

  const diffR =
    ar * (keyInt * 1.58 + fillNdl * 0.20 * ao + bounce * 0.65 * ao + 0.14 * ao);
  const diffG =
    ag * (keyInt * 1.28 + fillNdl * 0.26 * ao + bounce * 0.38 * ao + 0.13 * ao);
  const diffB =
    ab * (keyInt * 0.90 + fillNdl * 0.38 * ao + bounce * 0.18 * ao + 0.15 * ao);

  let colR = diffR + sss * 0.88 * ar + spec * 1.50 * specTintR + rim * 1.35;
  let colG = diffG + sss * 0.54 * ag + spec * 1.28 * specTintG + rim * 1.00;
  let colB = diffB + sss * 0.24 * ab + spec * 0.90 * specTintB + rim * 0.48;

  colR += emitR;
  colG += emitG;
  colB += emitB;

  // Subtle warm atmospheric depth separation toward the far wall (rich, NOT washed out!)
  if (mat === MAT_WALL || pz < -1.45) {
    const haze = smoothstep(-0.9, -2.15, pz) * 0.16;
    colR = mix(colR, 0.52, haze);
    colG = mix(colG, 0.39, haze);
    colB = mix(colB, 0.26, haze);
  }

  return [colR, colG, colB];
}

// --- Heroic Pixar Camera Setup (Zoomed-in so robot + loaf own ~72% of frame height!) ---
const CAM_X = 0.02;
const CAM_Y = 1.44;
const CAM_Z = 4.32;
const TARGET_X = 0.02;
const TARGET_Y = 1.44;
const TARGET_Z = 0.15;
const FOCAL = 2.28;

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

  const checkRobot = raySphereHit(CAM_X, CAM_Y, CAM_Z, dx, dy, dz, ROB_X, 1.15, ROB_Z, 1.36);
  const checkLoaf = raySphereHit(CAM_X, CAM_Y, CAM_Z, dx, dy, dz, BOARD_CX, BOARD_CY + 0.34, BOARD_CZ, 1.38);
  const checkProps = raySphereHit(CAM_X, CAM_Y, CAM_Z, dx, dy, dz, 0.0, 0.28, 0.42, 2.05);

  let t = 1.4;
  const maxT = 9.5;
  let hitMat = 0;

  if (!checkRobot && !checkLoaf && !checkProps) {
    let tHit = maxT;
    if (dy < -1e-4) {
      const tc = -CAM_Y / dy;
      if (tc > 0 && tc < tHit) {
        tHit = tc;
        hitMat = MAT_COUNTER;
      }
    }
    if (dz < -1e-4) {
      const tw = (-2.15 - CAM_Z) / dz;
      if (tw > 0 && tw < tHit) {
        tHit = tw;
        hitMat = MAT_WALL;
      }
    }
    if (hitMat === MAT_WALL && CAM_Y + dy * tHit > 1.72 && CAM_X + dx * tHit > 0.15) {
      t = Math.max(1.4, (-1.45 - CAM_Z) / dz);
      hitMat = 0;
    } else {
      t = tHit;
    }
  }

  if (hitMat === 0) {
    for (let i = 0; i < 76; i++) {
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
    out.r = 0.45;
    out.g = 0.36;
    out.b = 0.26;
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
  } else if (hitMat === MAT_WALL && pz < -2.13) {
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

// --- Post-Processing: Depth-of-Field, Sunlit Flour Cloud Puffs, God-Ray, Steam & ACES Filmic ---
interface Puff {
  x: number;
  y: number;
  rx: number;
  ry: number;
  alpha: number;
  depthMax: number;
  warmth: number;
}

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
  // 1. Creamy animated-feature Depth-of-Field blur on the background wall & shelf ONLY (depth > 5.4)
  const bgR = new Float32Array(WIDTH * HEIGHT);
  const bgG = new Float32Array(WIDTH * HEIGHT);
  const bgB = new Float32Array(WIDTH * HEIGHT);

  const rad = 10;
  for (let y = 0; y < HEIGHT; y++) {
    const row = y * WIDTH;
    for (let x = 0; x < WIDTH; x++) {
      const idx = row + x;
      if (depthBuf[idx] < 5.3) {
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
        if (depthBuf[j] >= 5.3) {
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
      if (depthBuf[idx] < 5.3) continue;
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let wSum = 0;
      for (let dy = -rad; dy <= rad; dy += 2) {
        const yy = clamp(y + dy, 0, HEIGHT - 1);
        const j = yy * WIDTH + x;
        if (depthBuf[j] >= 5.3) {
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

  // 2. Sculpted Billowing Flour Cloud Puffs (curling up from spilled flour sack & haloing robot silhouette!)
  const puffs: Puff[] = [
    // Luminous backlit flour clouds right behind robot's waist & arms (makes teal robot & red apron POP!)
    { x: -0.44, y: -0.34, rx: 0.36, ry: 0.24, alpha: 0.56, depthMax: 4.15, warmth: 1.0 },
    { x: -0.62, y: -0.46, rx: 0.32, ry: 0.22, alpha: 0.54, depthMax: 3.7, warmth: 0.96 },
    { x: -0.22, y: -0.14, rx: 0.38, ry: 0.28, alpha: 0.42, depthMax: 4.3, warmth: 1.0 },
    { x: 0.24, y: -0.18, rx: 0.36, ry: 0.24, alpha: 0.34, depthMax: 4.3, warmth: 0.94 },
    { x: 0.04, y: 0.14, rx: 0.42, ry: 0.26, alpha: 0.24, depthMax: 4.4, warmth: 1.0 },
    // Soft foreground wisps drifting in front of the spilled bag & lower edges (never obscuring robot's face!)
    { x: -0.48, y: -0.52, rx: 0.24, ry: 0.14, alpha: 0.34, depthMax: 0.0, warmth: 0.98 },
    { x: -0.34, y: -0.38, rx: 0.16, ry: 0.11, alpha: 0.22, depthMax: 0.0, warmth: 0.98 },
    { x: 0.44, y: 0.02, rx: 0.17, ry: 0.12, alpha: 0.18, depthMax: 0.0, warmth: 0.95 },
  ];

  const rng = makeRng(20261216);
  const motes: { x: number; y: number; r: number; bright: number; fg: boolean }[] = [];
  for (let i = 0; i < 150; i++) {
    const x = (rng() * 2 - 1) * 0.96;
    const y = (rng() * 2 - 1) * 0.92;
    const r = 0.002 + rng() * 0.007;
    const bright = 0.32 + rng() * 0.65;
    const fg = rng() < 0.48;
    // Keep foreground motes away from right over the robot's eyes
    if (fg && Math.abs(x + 0.04) < 0.24 && Math.abs(y - 0.02) < 0.18) continue;
    motes.push({ x, y, r, bright, fg });
  }

  const bokehs: { x: number; y: number; r: number; a: number }[] = [];
  for (let i = 0; i < 12; i++) {
    bokehs.push({
      x: -0.88 + rng() * 0.95,
      y: 0.18 + rng() * 0.75,
      r: 0.038 + rng() * 0.055,
      a: 0.08 + rng() * 0.12,
    });
  }

  const rgb = new Uint8Array(WIDTH * HEIGHT * 3);

  for (let py = 0; py < HEIGHT; py++) {
    const v = 1.0 - ((py + 0.5) / HEIGHT) * 2.0;
    const row = py * WIDTH;

    for (let px = 0; px < WIDTH; px++) {
      const u = ((px + 0.5) / WIDTH) * 2.0 - 1.0;
      const idx = row + px;

      let r = hdrR[idx];
      let g = hdrG[idx];
      let b = hdrB[idx];
      const depth = depthBuf[idx];

      // A. Rich warm golden diagonal morning sunbeam streaming from the left window!
      const beamCoord = u * 0.58 + v * 0.81;
      const beamMain = Math.exp(-Math.pow((beamCoord - 0.06) / 0.42, 2));
      const beamRay1 = Math.exp(-Math.pow((beamCoord - 0.24) / 0.13, 2)) * 0.52;
      const beamRay2 = Math.exp(-Math.pow((beamCoord + 0.14) / 0.14, 2)) * 0.42;
      const beamFalloff = smoothstep(0.95, -0.92, u) * smoothstep(-0.88, 0.72, v);
      const beamVal = (beamMain * 0.55 + beamRay1 + beamRay2) * beamFalloff * 0.22;
      r += beamVal * 1.25;
      g += beamVal * 0.88;
      b += beamVal * 0.38;

      // B. Soft warm golden bokeh orbs strictly in the background
      if (depth > 5.2) {
        for (let k = 0; k < bokehs.length; k++) {
          const bk = bokehs[k];
          const d = Math.hypot(u - bk.x, v - bk.y);
          if (d < bk.r) {
            const soft = smoothstep(bk.r, bk.r * 0.62, d) * bk.a;
            r += soft * 1.30;
            g += soft * 0.96;
            b += soft * 0.48;
          }
        }
      }

      // C. Billowing sunlit volumetric flour clouds!
      for (let k = 0; k < puffs.length; k++) {
        const pf = puffs[k];
        if (pf.depthMax > 0 && depth < pf.depthMax) continue;
        const du = (u - pf.x) / pf.rx;
        const dv = (v - pf.y) / pf.ry;
        const r2 = du * du + dv * dv;
        if (r2 < 1.0) {
          const baseFall = (1.0 - r2) * (1.0 - r2);
          const puffN = 0.48 + 0.72 * fbm2(u * 5.2 + k * 3.1, v * 5.2 - k * 2.3);
          const a = clamp(baseFall * puffN * pf.alpha, 0, 0.72);
          const pr = 1.10 * pf.warmth;
          const pg = 1.02 * pf.warmth;
          const pb = 0.89 * pf.warmth;
          r = mix(r, pr, a);
          g = mix(g, pg, a);
          b = mix(b, pb, a);
        }
      }

      // D. Warm fragrant steam wisps curling up above the freshly baked sourdough loaf!
      if (v > 0.48 && v < 0.96 && u > -0.36 && u < 0.42) {
        for (let s = 0; s < 3; s++) {
          const baseX = -0.14 + s * 0.17;
          const sy = (v - 0.50) / 0.44;
          if (sy > 0 && sy < 1) {
            const waveX = baseX + Math.sin(sy * 7.2 + s * 2.2) * 0.045;
            const dSteam = Math.abs(u - waveX) / (0.022 + sy * 0.048);
            if (dSteam < 1.0) {
              const stA = (1.0 - dSteam * dSteam) * Math.sin(sy * Math.PI) * 0.16;
              r = mix(r, 1.12, stA);
              g = mix(g, 1.02, stA);
              b = mix(b, 0.88, stA);
            }
          }
        }
      }

      // E. Gentle warm bloom on the glowing visor eyes
      if (matBuf[idx] === MAT_ROBOT_SCREEN) {
        const excess = Math.max(0, Math.max(r, g) - 0.90);
        r += excess * 0.16;
        g += excess * 0.12;
        b += excess * 0.04;
      }

      // F. Warm cinematic vignette (focuses viewer straight onto the robot + loaf!)
      const vigR = Math.hypot(u * 0.86, v * 0.86);
      const vig = 1.0 - smoothstep(0.56, 1.32, vigR) * 0.36;
      r *= vig;
      g *= vig;
      b *= vig;

      // Balanced film exposure
      r *= 1.05;
      g *= 1.02;
      b *= 0.97;

      // ACES Filmic Tone Mapping
      const tonemap = (x: number): number => {
        const a = 2.51;
        const bb = 0.03;
        const c = 2.43;
        const d = 0.59;
        const e = 0.14;
        return clamp((x * (a * x + bb)) / (x * (c * x + d) + e), 0, 1);
      };

      const tr = Math.pow(tonemap(r), 1 / 2.2);
      const tg = Math.pow(tonemap(g), 1 / 2.2);
      const tb = Math.pow(tonemap(b), 1 / 2.2);

      const o = idx * 3;
      rgb[o] = clamp(Math.round(tr * 255), 0, 255);
      rgb[o + 1] = clamp(Math.round(tg * 255), 0, 255);
      rgb[o + 2] = clamp(Math.round(tb * 255), 0, 255);
    }
  }

  // Illuminated floating flour motes
  for (let i = 0; i < motes.length; i++) {
    const m = motes[i];
    const cx = Math.round((m.x + 1) * 0.5 * WIDTH);
    const cy = Math.round((1 - m.y) * 0.5 * HEIGHT);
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
        if (!m.fg && depthBuf[idx] < 4.5) continue;
        const a = (1.0 - dist * dist) * m.bright * 0.72;
        const o = idx * 3;
        rgb[o] = clamp(Math.round(mix(rgb[o], 255, a)), 0, 255);
        rgb[o + 1] = clamp(Math.round(mix(rgb[o + 1], 246, a)), 0, 255);
        rgb[o + 2] = clamp(Math.round(mix(rgb[o + 2], 228, a)), 0, 255);
      }
    }
  }

  return rgb;
}

// --- Pure Node Built-in PNG Encoder (Paeth filter + deflate level 9) ---
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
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
    raw[rowStart] = 4; // Paeth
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
  ihdr[8] = 8;
  ihdr[9] = 2;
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

  // Adaptive 4x supersampling on silhouette/material/face edges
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

  const rgb = applyAtmosphereAndTonemap(hdrR, hdrG, hdrB, depthBuf, matBuf);

  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, 'entry.png');
  const png = encodePNG(WIDTH, HEIGHT, rgb);
  fs.writeFileSync(outPath, png);

  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  console.log(`Rendered ${WIDTH}x${HEIGHT} (${png.length} bytes) in ${elapsed}s -> ${outPath}`);
}

main();
