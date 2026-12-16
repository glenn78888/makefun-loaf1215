import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

// ============================================================================
// Loaf Achieved: A Flour-Dusted Robot's First Sourdough (v3)
// High-speed, zero-allocation 3D SDF Raymarcher + Warm Film Concept Compositor
// Zero external dependencies; Node 22 built-ins only; 100% deterministic.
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

// --- SDF Primitives (inline scalar math, zero allocations) ---
function sdSphere(px: number, py: number, pz: number, r: number): number {
  return Math.sqrt(px * px + py * py + pz * pz) - r;
}

function sdEllipsoid(
  px: number,
  py: number,
  pz: number,
  rx: number,
  ry: number,
  rz: number,
): number {
  const ux = px / rx;
  const uy = py / ry;
  const uz = pz / rz;
  const k0 = Math.sqrt(ux * ux + uy * uy + uz * uz);
  if (k0 < 1e-6) return -Math.min(rx, ry, rz);
  const vx = ux / rx;
  const vy = uy / ry;
  const vz = uz / rz;
  const k1 = Math.sqrt(vx * vx + vy * vy + vz * vz);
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
  return (
    Math.sqrt(mx * mx + my * my + mz * mz) +
    Math.min(Math.max(qx, Math.max(qy, qz)), 0) -
    r
  );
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
  const h = clamp(
    (pax * bax + pay * bay + paz * baz) / (bax * bax + bay * bay + baz * baz),
    0,
    1,
  );
  const dx = pax - bax * h;
  const dy = pay - bay * h;
  const dz = paz - baz * h;
  return Math.sqrt(dx * dx + dy * dy + dz * dz) - r;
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
  const h = clamp(
    (pax * bax + pay * bay + paz * baz) / (bax * bax + bay * bay + baz * baz),
    0,
    1,
  );
  const dx = pax - bax * h;
  const dy = pay - bay * h;
  const dz = paz - baz * h;
  return Math.sqrt(dx * dx + dy * dy + dz * dz) - (ra + (rb - ra) * h);
}

function sdCylinderY(px: number, py: number, pz: number, r: number, h: number): number {
  const dx = Math.sqrt(px * px + pz * pz) - r;
  const dy = Math.abs(py) - h;
  const mx = dx > 0 ? dx : 0;
  const my = dy > 0 ? dy : 0;
  return Math.min(Math.max(dx, dy), 0) + Math.sqrt(mx * mx + my * my);
}

function sdCylinderX(px: number, py: number, pz: number, r: number, h: number): number {
  const dr = Math.sqrt(py * py + pz * pz) - r;
  const dx = Math.abs(px) - h;
  const mr = dr > 0 ? dr : 0;
  const mx = dx > 0 ? dx : 0;
  return Math.min(Math.max(dr, dx), 0) + Math.sqrt(mr * mr + mx * mx);
}

function sdTorusY(px: number, py: number, pz: number, R: number, r: number): number {
  const qx = Math.sqrt(px * px + pz * pz) - R;
  return Math.sqrt(qx * qx + py * py) - r;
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

const HEAD_CX = ROB_X;
const HEAD_CY = 1.47;
const HEAD_CZ = ROB_Z + 0.03;
const HEAD_ROLL = 0.08;
const HEAD_COS_R = Math.cos(HEAD_ROLL);
const HEAD_SIN_R = Math.sin(HEAD_ROLL);
const HEAD_PITCH = -0.075;
const HEAD_COS_P = Math.cos(HEAD_PITCH);
const HEAD_SIN_P = Math.sin(HEAD_PITCH);

const BOARD_CX = 0.06;
const BOARD_CY = 2.13;
const BOARD_CZ = 0.19;
const BOARD_TILT = -0.195;
const BOARD_COS = Math.cos(BOARD_TILT);
const BOARD_SIN = Math.sin(BOARD_TILT);

const BAG_X = -1.18;
const BAG_Y = 0.205;
const BAG_Z = 0.24;
const BAG_ANG = -0.32;
const BAG_COS = Math.cos(BAG_ANG);
const BAG_SIN = Math.sin(BAG_ANG);

// Zero-allocation scalar registers for coordinate transforms, normals & shading
let hlx = 0;
let hly = 0;
let hlz = 0;
function toHeadLocal(x: number, y: number, z: number): void {
  const dx = x - HEAD_CX;
  const dy = y - HEAD_CY;
  const dz = z - HEAD_CZ;
  const rx = dx * HEAD_COS_R + dy * HEAD_SIN_R;
  const ry = -dx * HEAD_SIN_R + dy * HEAD_COS_R;
  hlx = rx;
  hly = ry * HEAD_COS_P - dz * HEAD_SIN_P;
  hlz = ry * HEAD_SIN_P + dz * HEAD_COS_P;
}

let blx = 0;
let bly = 0;
let blz = 0;
function toBoardLocal(x: number, y: number, z: number): void {
  const dx = x - BOARD_CX;
  const dy = y - BOARD_CY;
  const dz = z - BOARD_CZ;
  blx = dx * BOARD_COS + dy * BOARD_SIN;
  bly = -dx * BOARD_SIN + dy * BOARD_COS;
  blz = dz;
}

// Reusable global hit registers (zero GC overhead)
let hitD = 1e9;
let hitMat = 0;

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

// Seamless smooth spilled flour heightfield fused directly into the countertop (ZERO edge ring!)
function flourMoundHeight(x: number, z: number, detail: boolean): number {
  const dx1 = (x + 0.78) * 0.96;
  const dz1 = (z - 0.40) * 1.15;
  const dx2 = (x + 0.72) * 1.48;
  const dz2 = (z - 0.34) * 1.55;
  const dx3 = (x + 0.30) * 1.18;
  const dz3 = (z - 0.62) * 1.40;
  const r1 = dx1 * dx1 + dz1 * dz1;
  const r2 = dx2 * dx2 + dz2 * dz2;
  const r3 = dx3 * dx3 + dz3 * dz3;
  if (r1 > 4.2 && r3 > 3.6) return 0;
  const base =
    0.145 * Math.exp(-r1 * 3.4) +
    0.105 * Math.exp(-r2 * 5.8) +
    0.044 * Math.exp(-r3 * 4.5);
  if (!detail || base < 0.004) return base;
  const n = (noise3(x * 4.5, 1.3, z * 4.5) - 0.45) * 0.032;
  return Math.max(0, base + n * smoothstep(0.005, 0.06, base));
}

// --- SDF: Robot ---
function evalRobot(x: number, y: number, z: number): void {
  let d = hitD;
  let mat = hitMat;

  const rx = x - ROB_X;
  const rz = z - ROB_Z;

  const br = Math.sqrt(rx * rx + (y - 1.15) * (y - 1.15) + rz * rz) - 1.36;
  if (br > d) return;

  // 1. Feet & Legs
  if (y < 0.56) {
    const lx = rx + 0.23;
    const lz = rz - 0.05;
    const dFootL = smax(sdEllipsoid(lx, y - 0.075, lz - 0.05, 0.145, 0.105, 0.21), -y, 0.02);
    const rfx = rx - 0.23;
    const rfz = rz + 0.02;
    const dFootR = smax(sdEllipsoid(rfx, y - 0.075, rfz - 0.05, 0.145, 0.105, 0.21), -y, 0.02);
    const dFeet = dFootL < dFootR ? dFootL : dFootR;
    if (dFeet < d) {
      d = dFeet;
      mat = MAT_ROBOT_TEAL;
    }

    const dSoleL = smax(sdEllipsoid(lx, y - 0.022, lz - 0.05, 0.15, 0.038, 0.215), -y, 0.01);
    const dSoleR = smax(sdEllipsoid(rfx, y - 0.022, rfz - 0.05, 0.15, 0.038, 0.215), -y, 0.01);
    const dSoles = dSoleL < dSoleR ? dSoleL : dSoleR;
    if (dSoles < d) {
      d = dSoles;
      mat = MAT_ROBOT_DARK;
    }

    const dLegL = sdCapsule(rx, y, rz, -0.22, 0.12, 0.03, -0.18, 0.44, 0.0, 0.068);
    const dLegR = sdCapsule(rx, y, rz, 0.22, 0.12, -0.02, 0.18, 0.44, 0.0, 0.068);
    const dLegs = (dLegL < dLegR ? dLegL : dLegR) + Math.sin(y * 68) * 0.006;
    if (dLegs < d) {
      d = dLegs;
      mat = MAT_ROBOT_BRASS;
    }
  }

  // 2. Torso, Neck & Conforming Kitchen Apron
  if (y > 0.24 && y < 1.28) {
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

    // Conforming Gingham Kitchen Apron hugging outside of dTorso
    if (y > 0.32 && y < 1.12 && Math.abs(rx) < 0.56) {
      const dShell = Math.abs(dTorso - 0.024) - 0.013;
      const dSkirtMask = sdRoundBox(rx, y - 0.55, rz - 0.26, 0.365, 0.20, 0.285, 0.03);
      const dBibMask = sdRoundBox(rx, y - 0.85, rz - 0.28, 0.215, 0.145, 0.26, 0.025);
      const dApronRegion = smin(dSkirtMask, dBibMask, 0.035);
      const hemWave = Math.sin(rx * 24.0 + 0.5) * 0.004 * smoothstep(0.55, 0.35, y);
      let dApron = smax(dShell, dApronRegion, 0.012) + hemWave;

      // Raised front pocket
      const dPocketShell = Math.abs(dTorso - 0.040) - 0.010;
      const dPocketMask = sdRoundBox(rx, y - 0.54, rz - 0.36, 0.142, 0.086, 0.18, 0.016);
      const dPocket = smax(dPocketShell, dPocketMask, 0.008);
      dApron = smin(dApron, dPocket, 0.008);

      if (dApron < d) {
        d = dApron;
        mat = MAT_APRON;
      }

      // Snug waist tie strap hugging torso + neck straps
      const dWaistStrap = smax(Math.abs(dTorso - 0.028) - 0.010, Math.abs(y - 0.745) - 0.019, 0.006);
      const dNeckStrapL = sdCapsule(rx, y, rz, -0.175, 0.96, 0.29, -0.17, 1.07, 0.11, 0.014);
      const dNeckStrapR = sdCapsule(rx, y, rz, 0.175, 0.96, 0.29, 0.17, 1.07, 0.11, 0.014);
      const dStraps = Math.min(dWaistStrap, Math.min(dNeckStrapL, dNeckStrapR));
      if (dStraps < d) {
        d = dStraps;
        mat = MAT_APRON_STRAP;
      }

      // Adorable wooden spoon clearly peeking out of the front apron pocket!
      if (rz > 0.34 && rx > -0.05 && rx < 0.30) {
        const dSpoonH = sdCapsule(rx, y, rz, 0.06, 0.56, 0.47, 0.145, 0.74, 0.46, 0.015);
        const dSpoonHead = sdEllipsoid(rx - 0.158, y - 0.768, rz - 0.458, 0.038, 0.052, 0.017);
        const dSpoon = smin(dSpoonH, dSpoonHead, 0.012);
        if (dSpoon < d) {
          d = dSpoon;
          mat = MAT_WOOD_PROP;
        }
      }
    }
  }

  // 3. Raised Arms, Brass Joints & Mitten Hands
  if (y > 0.80) {
    const dShL = sdSphere(rx + 0.41, y - 0.96, rz, 0.092);
    const dShR = sdSphere(rx - 0.41, y - 0.96, rz, 0.092);
    const dArmL1 = sdTaperedCapsule(rx, y, rz, -0.42, 0.96, 0.0, -0.72, 1.48, 0.06, 0.068, 0.062);
    const dArmL2 = sdTaperedCapsule(rx, y, rz, -0.72, 1.48, 0.06, -0.52, 2.13, 0.04, 0.062, 0.058);
    const dArmR1 = sdTaperedCapsule(rx, y, rz, 0.42, 0.96, 0.0, 0.76, 1.41, 0.06, 0.068, 0.062);
    const dArmR2 = sdTaperedCapsule(rx, y, rz, 0.76, 1.41, 0.06, 0.63, 1.96, 0.04, 0.062, 0.058);

    const dArmL = smin(dArmL1, dArmL2, 0.08);
    const dArmR = smin(dArmR1, dArmR2, 0.08);
    const dArms = dArmL < dArmR ? dArmL : dArmR;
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
    const dHands = dHandL < dHandR ? dHandL : dHandR;
    if (dHands < d) {
      d = dHands;
      mat = MAT_ROBOT_TEAL;
    }
  }

  // 4. Big Charming Retro Head + Fitted Rounded-Rect Curved Glass Screen + Jaunty Chef Hat
  if (y > 1.05 && y < 2.15) {
    toHeadLocal(x, y, z);
    const hx = hlx;
    const hy = hly;
    const hz = hlz;

    const dHeadShell = sdRoundBox(hx, hy, hz, 0.35, 0.245, 0.24, 0.135);
    const dCheeks = sdEllipsoid(hx, hy + 0.075, hz - 0.03, 0.45, 0.265, 0.335);
    const dHead = smin(dHeadShell, dCheeks, 0.11);

    const dRecess = sdRoundBox(hx, hy + 0.005, hz - 0.385, 0.312, 0.196, 0.08, 0.08);
    const dHeadCarved = smax(dHead, -dRecess, 0.022);
    if (dHeadCarved < d) {
      d = dHeadCarved;
      mat = MAT_ROBOT_TEAL;
    }

    const dBezelOuter = sdRoundBox(hx, hy + 0.005, hz - 0.305, 0.348, 0.232, 0.036, 0.095);
    const dBezelInner = sdRoundBox(hx, hy + 0.005, hz - 0.315, 0.305, 0.190, 0.09, 0.08);
    const dBezel = smax(dBezelOuter, -dBezelInner, 0.01);
    if (dBezel < d) {
      d = dBezel;
      mat = MAT_ROBOT_CREAM;
    }

    // Sleek full-fit rounded-rectangle gently convex CRT glass visor (zero corner gap!)
    const domeBulge = clamp(1.0 - (hx * hx * 6.5 + hy * hy * 14.0), 0, 1) * 0.032;
    const dVisor = sdRoundBox(hx, hy + 0.005, hz - (0.285 + domeBulge), 0.308, 0.193, 0.048, 0.078);
    if (dVisor < d) {
      d = dVisor;
      mat = MAT_ROBOT_SCREEN;
    }

    // Retro oven-timer ear knobs
    const dEarL = sdCylinderX(hx + 0.49, hy, hz, 0.098, 0.045);
    const dEarR = sdCylinderX(hx - 0.49, hy, hz, 0.098, 0.045);
    const dEars = dEarL < dEarR ? dEarL : dEarR;
    if (dEars < d) {
      d = dEars;
      mat = MAT_ROBOT_BRASS;
    }
    const dEarCapL = sdCylinderX(hx + 0.54, hy, hz, 0.064, 0.024);
    const dEarCapR = sdCylinderX(hx - 0.54, hy, hz, 0.064, 0.024);
    const dEarCaps = dEarCapL < dEarCapR ? dEarCapL : dEarCapR;
    if (dEarCaps < d) {
      d = dEarCaps;
      mat = MAT_ROBOT_CREAM;
    }

    // Jaunty puffed white chef toque perched playfully on upper-left of head
    const cx0 = hx + 0.25;
    const cy0 = hy - 0.36;
    const cz0 = hz - 0.02;
    if (cx0 * cx0 + cy0 * cy0 + cz0 * cz0 < 0.16) {
      const ct = 0.46;
      const ccos = Math.cos(ct);
      const csin = Math.sin(ct);
      const chx = cx0 * ccos - cy0 * csin;
      const chy = cx0 * csin + cy0 * ccos;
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
  }

  hitD = d;
  hitMat = mat;
}

// --- SDF: Wooden Bread Paddle + Hilariously Lopsided Artisan Sourdough Loaf ---
function evalLoafAndBoard(x: number, y: number, z: number, detail: boolean): void {
  let d = hitD;
  let mat = hitMat;

  const dx0 = x - BOARD_CX;
  const dy0 = y - (BOARD_CY + 0.34);
  const dz0 = z - BOARD_CZ;
  if (Math.sqrt(dx0 * dx0 + dy0 * dy0 + dz0 * dz0) - 1.38 > d) return;

  toBoardLocal(x, y, z);
  const bx = blx;
  const by = bly;
  const bz = blz;

  // 1. Rustic Wooden Bread Paddle
  const dBoardMain = sdRoundBox(bx, by, bz, 0.78, 0.04, 0.44, 0.032);
  const dHandle = sdRoundBox(bx + 1.00, by, bz, 0.25, 0.028, 0.11, 0.022);
  const dHole = sdCylinderY(bx + 1.16, by, bz, 0.038, 0.09);
  const dBoard = smax(smin(dBoardMain, dHandle, 0.04), -dHole, 0.01);
  if (dBoard < d) {
    d = dBoard;
    mat = MAT_BOARD;
  }

  // 2. Hilariously Lopsided, Collapsing, Heavy-Sagging Artisan Sourdough Boule!
  const lx = bx - 0.02;
  const ly = by - 0.045;
  const lz = bz;

  // Left-center proud tall boule dome (leaning strongly right!)
  const leanX = lx - ly * 0.25;
  const dDomeMain = sdEllipsoid(leanX + 0.24, ly - 0.36, lz, 0.48, 0.41, 0.40);

  // Heavy slumped right-side dough belly (broad smooth blend — ONE continuous lopsided loaf!)
  const dMidSag = sdEllipsoid(lx - 0.22, ly - 0.26, lz - 0.01, 0.48, 0.29, 0.39);

  // Comical heavy drooping right shoulder oozing smoothly over the right edge of the wooden board!
  const dropAmt = smoothstep(0.32, 0.88, lx) * 0.21;
  const dOverhang = sdEllipsoid(lx - 0.56, ly - 0.18 + dropAmt, lz + 0.01, 0.34, 0.22, 0.33);

  let dLoaf = smin(dDomeMain, dMidSag, 0.22);
  dLoaf = smin(dLoaf, dOverhang, 0.19);

  // Subtle humorous sagging gravity crease on the right flank (never pinches it off!)
  const slumpCrease =
    Math.exp(-Math.pow((lx - 0.30 + ly * 0.28) / 0.10, 2)) *
    smoothstep(0.08, 0.35, ly) *
    0.024;
  dLoaf += slumpCrease;

  // Flatten underside onto the board where supported (right overhang droops gently over edge!)
  const onBoardMask = smoothstep(0.86, 0.66, bx);
  if (onBoardMask > 0.01) {
    const flatPlane = -(by - 0.042);
    dLoaf = smax(dLoaf, flatPlane * onBoardMask - (1 - onBoardMask) * 0.35, 0.055);
  }

  // Only compute expensive organic crust noise + artisan score ear when close to loaf surface!
  let scoreCut = 0;
  if (dLoaf < 0.14) {
    if (detail) {
      const crustBump =
        (fbm3(lx * 4.8, ly * 4.8, lz * 4.8) - 0.5) * 0.032 +
        (noise3(lx * 14.0, ly * 14.0, lz * 14.0) - 0.5) * 0.010;
      dLoaf += crustBump;
    }

    // Crisp, appetizing, SHALLOW front-top diagonal artisan sourdough score & flared ear!
    const sx = lx + 0.22;
    const sy = ly - 0.43;
    const slashU = sx * 0.82 + sy * 0.57;
    const slashV = -sx * 0.57 + sy * 0.82;
    const slashCurve = slashV - 0.055 * Math.sin(slashU * 4.6);
    const slashFrontMask = smoothstep(0.04, 0.22, lz);
    const slashLenMask = smoothstep(0.39, 0.22, Math.abs(slashU));
    const slashMask = slashFrontMask * slashLenMask;

    // Crispy flared sourdough ear ridge on upper side of the cut
    const earRidge =
      Math.exp(-Math.pow((slashCurve - 0.072) / 0.042, 2)) * slashMask * 0.048;
    dLoaf -= earRidge;

    // Warm shallow open score belly (never traps dark shadow!)
    scoreCut =
      Math.exp(-Math.pow((slashCurve + 0.012) / 0.076, 2)) * slashMask * 0.042;
    dLoaf += scoreCut;
  }

  if (dLoaf < d) {
    d = dLoaf;
    mat = scoreCut > 0.016 ? MAT_LOAF_CRUMB : MAT_LOAF_CRUST;
  }

  hitD = d;
  hitMat = mat;
}

// --- SDF: Storytelling Kitchen Props (Toppled Paper Flour Bag, Rolling Pin, Ceramic Bowl) ---
function evalProps(x: number, y: number, z: number, detail: boolean): void {
  let d = hitD;
  let mat = hitMat;

  if (y > 0.92 && d < y - 0.92) return;

  // 1. Crumpled Kraft Paper Flour Sack on left counter, pouring a plump cascade of white flour!
  const bx0 = x - BAG_X;
  const by0 = y - BAG_Y;
  const bz0 = z - BAG_Z;
  const bagBound = Math.sqrt(bx0 * bx0 + by0 * by0 + bz0 * bz0) - 0.62;
  if (bagBound < d) {
    const lx = bx0 * BAG_COS - bz0 * BAG_SIN;
    const lz = bx0 * BAG_SIN + bz0 * BAG_COS;
    const pinch = 1.0 - smoothstep(0.05, 0.38, lx) * 0.16;
    const earPinch = 1.0 + smoothstep(-0.18, -0.36, lx) * 0.14;
    let dBag = sdRoundBox(lx, by0, lz, 0.34, 0.18 * pinch, 0.21 * pinch * earPinch, 0.075);
    if (detail && dBag < 0.08) {
      dBag += (noise3(lx * 8.0, by0 * 8.0, lz * 8.0) - 0.5) * 0.024;
    }
    const dMouth = sdEllipsoid(lx - 0.36, by0 - 0.01, lz, 0.16, 0.11, 0.14);
    dBag = smax(dBag, -dMouth, 0.025);
    dBag = smax(dBag, -y, 0.02);
    if (dBag < d) {
      d = dBag;
      mat = MAT_FLOUR_BAG;
    }

    // Plump snowy white flour cascade overflowing right out of the bag's open mouth!
    let dSpill = smin(
      sdEllipsoid(lx - 0.33, by0 + 0.035, lz, 0.165, 0.125, 0.148),
      sdEllipsoid(lx - 0.46, by0 + 0.12, lz - 0.02, 0.18, 0.095, 0.16),
      0.06,
    );
    if (detail && dSpill < 0.06) {
      dSpill += (noise3(lx * 10, by0 * 10, lz * 10) - 0.5) * 0.016;
    }
    if (dSpill < d) {
      d = dSpill;
      mat = MAT_FLOUR_MOUND;
    }
  }

  // 2. Flour-dusted wooden rolling pin resting diagonally in front-left
  const rpx = x + 0.86;
  const rpy = y - 0.08;
  const rpz = z - 0.86;
  if (Math.sqrt(rpx * rpx + rpy * rpy + rpz * rpz) - 0.55 < d) {
    const dRollBody = sdCapsule(x, y, z, -1.14, 0.072, 0.77, -0.58, 0.072, 0.96, 0.064);
    const dRollH1 = sdCapsule(x, y, z, -1.27, 0.072, 0.72, -1.14, 0.072, 0.77, 0.025);
    const dRollH2 = sdCapsule(x, y, z, -0.58, 0.072, 0.96, -0.45, 0.072, 1.01, 0.025);
    const dPin = Math.min(dRollBody, Math.min(dRollH1, dRollH2));
    if (dPin < d) {
      d = dPin;
      mat = MAT_WOOD_PROP;
    }
  }

  // 3. Warm Glazed Terracotta Mixing Bowl on right counter
  const mbx = x - 1.15;
  const mby = y - 0.23;
  const mbz = z - 0.42;
  if (Math.sqrt(mbx * mbx + mby * mby + mbz * mbz) - 0.55 < d) {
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
    const dBowlSpoon = sdCapsule(x, y, z, 1.07, 0.12, 0.39, 1.40, 0.62, 0.35, 0.021);
    if (dBowlSpoon < d) {
      d = dBowlSpoon;
      mat = MAT_WOOD_PROP;
    }
  }

  hitD = d;
  hitMat = mat;
}

// --- Full Scene SDF ---
function mapScene(
  x: number,
  y: number,
  z: number,
  checkRobot: boolean,
  checkLoaf: boolean,
  checkProps: boolean,
  detail: boolean,
): void {
  // Seamless countertop + smooth integrated flour mound heightfield (ZERO seam ring!)
  let d = y;
  let mat = MAT_COUNTER;
  if (y < 0.34 && x > -2.1 && x < 1.15 && z > -0.65 && z < 1.75) {
    const hM = flourMoundHeight(x, z, detail);
    if (hM > 0) {
      d = (y - hM) * 0.88;
    }
  }

  const dWall = z + 2.15;
  if (dWall < d) {
    d = dWall;
    mat = MAT_WALL;
  }

  // Cozy kitchen shelf & blurred background copper cookware on upper right
  if (z < -1.45 && y > 1.75 && x > 0.15) {
    const dShelf = sdRoundBox(x - 1.25, y - 2.38, z + 1.94, 1.05, 0.052, 0.22, 0.02);
    if (dShelf < d) {
      d = dShelf;
      mat = MAT_WOOD_PROP;
    }
    const dPot = sdCylinderY(x - 1.42, y - 2.60, z + 1.92, 0.17, 0.15);
    if (dPot < d) {
      d = dPot;
      mat = MAT_COPPER;
    }
    const dJar = sdCylinderY(x - 1.02, y - 2.63, z + 1.95, 0.12, 0.19);
    if (dJar < d) {
      d = dJar;
      mat = MAT_ROBOT_CREAM;
    }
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
    const dPan = sdCylinderY(x - 1.58, y - 1.98, z + 2.02, 0.025, 0.15);
    const dPanBody = sdEllipsoid(x - 1.58, y - 1.96, z + 2.02, 0.20, 0.20, 0.045);
    const dHang = dPan < dPanBody ? dPan : dPanBody;
    if (dHang < d) {
      d = dHang;
      mat = MAT_COPPER;
    }
  }

  hitD = d;
  hitMat = mat;

  if (checkRobot) evalRobot(x, y, z);
  if (checkLoaf) evalLoafAndBoard(x, y, z, detail);
  if (checkProps) evalProps(x, y, z, detail);
}

let gnx = 0;
let gny = 1;
let gnz = 0;
function calcNormal(
  x: number,
  y: number,
  z: number,
  cR: boolean,
  cL: boolean,
  cP: boolean,
): void {
  const e = 0.0024;
  mapScene(x + e, y - e, z - e, cR, cL, cP, true);
  const d1 = hitD;
  mapScene(x - e, y - e, z + e, cR, cL, cP, true);
  const d2 = hitD;
  mapScene(x - e, y + e, z - e, cR, cL, cP, true);
  const d3 = hitD;
  mapScene(x + e, y + e, z + e, cR, cL, cP, true);
  const d4 = hitD;
  const nx = d1 - d2 - d3 + d4;
  const ny = -d1 - d2 + d3 + d4;
  const nz = -d1 + d2 - d3 + d4;
  const inv = 1.0 / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1);
  gnx = nx * inv;
  gny = ny * inv;
  gnz = nz * inv;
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
  let t = 0.036;
  const cP = oy < 1.05;
  for (let i = 0; i < 18 && t < maxT; i++) {
    mapScene(ox + lx * t, oy + ly * t, oz + lz * t, true, true, cP, false);
    if (hitD < 0.0022) return 0.0;
    const s = (k * hitD) / t;
    if (s < res) res = s;
    t += clamp(hitD, 0.032, 0.30);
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
  for (let i = 1; i <= 4; i++) {
    const dist = 0.03 + 0.095 * i;
    mapScene(px + nx * dist, py + ny * dist, pz + nz * dist, cR, cL, cP, false);
    occ += (dist - hitD) * sca;
    sca *= 0.65;
  }
  return clamp(1.0 - 1.90 * occ, 0.16, 1.0);
}

// --- Expressive Robot Face Screen Shader ---
let fR = 0;
let fG = 0;
let fB = 0;
let fER = 0;
let fEG = 0;
let fEB = 0;
let fFlour = 0;

function shadeRobotFace(hx: number, hy: number): void {
  fR = 0.018;
  fG = 0.028;
  fB = 0.038;

  let emitR = 0.0;
  let emitG = 0.0;
  let emitB = 0.0;

  // Soft warm inner CRT glow across rounded screen
  const rad = Math.hypot(hx / 0.31, hy / 0.19);
  const bgGlow = Math.exp(-rad * rad * 1.4) * 0.045;
  emitR += bgGlow * 0.38;
  emitG += bgGlow * 0.66;
  emitB += bgGlow * 0.78;

  // --- LEFT EYE (hx < 0): Big wide hopeful sparkling eye! ---
  const elx = hx + 0.122;
  const ely = hy - 0.010;
  const dEyeL = Math.hypot(elx * 1.02, ely * 0.90);
  const glowL = Math.exp(-Math.pow(Math.max(0, dEyeL - 0.060) / 0.048, 2)) * 0.56;
  const irisL = smoothstep(0.074, 0.062, dEyeL);
  const lowerLid = smoothstep(-0.052, -0.033, ely - elx * elx * 1.85);
  const eyeLMask = irisL * lowerLid;

  const pupilD = Math.hypot(elx - 0.008, ely - 0.011);
  const pupilMask = smoothstep(0.037, 0.028, pupilD);
  const catch1 = smoothstep(0.022, 0.013, Math.hypot(elx + 0.016, ely - 0.026));
  const catch2 = smoothstep(0.011, 0.006, Math.hypot(elx - 0.019, ely + 0.010));

  const eyeColR = mix(1.0, 0.18, pupilMask * 0.72) + catch1 * 1.38 + catch2 * 0.92;
  const eyeColG = mix(0.86, 0.16, pupilMask * 0.72) + catch1 * 1.38 + catch2 * 0.92;
  const eyeColB = mix(0.42, 0.10, pupilMask * 0.72) + catch1 * 1.28 + catch2 * 0.85;

  emitR += glowL * 0.98 + eyeLMask * eyeColR * 1.55;
  emitG += glowL * 0.74 + eyeLMask * eyeColG * 1.55;
  emitB += glowL * 0.24 + eyeLMask * eyeColB * 1.55;

  // Hopeful raised eyebrow arc above left eye
  const bxL = clamp(elx, -0.056, 0.056);
  const byL = 0.097 - 3.2 * bxL * bxL + bxL * 0.12;
  const dBrowL = Math.hypot(elx - bxL, ely - byL);
  const browL = smoothstep(0.012, 0.006, dBrowL) * 0.88;
  emitR += browL * 1.1;
  emitG += browL * 0.85;
  emitB += browL * 0.35;

  // --- RIGHT EYE (hx > 0): Proud joyful squinting eye (`^` arc!) ---
  const erx = hx - 0.122;
  const ery = hy - 0.014;
  const arcX = clamp(erx, -0.074, 0.074);
  const arcY = 0.034 - 6.3 * arcX * arcX;
  const dSquint = Math.hypot(erx - arcX, ery - arcY);
  const squintCore = smoothstep(0.022, 0.012, dSquint);
  const squintGlow = Math.exp(-Math.pow(dSquint / 0.042, 2)) * 0.62;

  emitR += squintGlow * 1.0 + squintCore * 1.78;
  emitG += squintGlow * 0.76 + squintCore * 1.52;
  emitB += squintGlow * 0.25 + squintCore * 0.78;

  // --- EARNEST PROUD BEAMING SMILE ---
  const mx = clamp(hx, -0.060, 0.060);
  const my = -0.088 + 6.8 * mx * mx;
  const dMouth = Math.hypot(hx - mx, hy - my);
  const mouthCore = smoothstep(0.014, 0.007, dMouth);
  const mouthGlow = Math.exp(-Math.pow(dMouth / 0.026, 2)) * 0.44;
  emitR += mouthGlow * 1.0 + mouthCore * 1.48;
  emitG += mouthGlow * 0.70 + mouthCore * 1.22;
  emitB += mouthGlow * 0.25 + mouthCore * 0.56;

  // --- ROSY CHEEK BLUSHES ---
  const blushL = Math.exp(-Math.pow(Math.hypot((hx + 0.20) * 0.8, (hy + 0.072) * 1.35) / 0.046, 2));
  const blushR = Math.exp(-Math.pow(Math.hypot((hx - 0.20) * 0.8, (hy + 0.072) * 1.35) / 0.046, 2));
  const blush = (blushL + blushR) * 0.56;
  emitR += blush * 1.25;
  emitG += blush * 0.34;
  emitB += blush * 0.26;

  // Subtle CRT scanlines
  const scan = 0.94 + 0.06 * Math.sin(hy * 240.0);
  emitR *= scan;
  emitG *= scan;
  emitB *= scan;

  // Charming powdery white flour smudges on upper-left & lower-left glass corners (never blocking eyes!)
  const smudgeNoise = fbm2(hx * 16 + 2.1, hy * 16 - 1.3);
  const corner1 =
    smoothstep(0.16, 0.03, Math.hypot(hx + 0.26, hy - 0.145)) *
    smoothstep(0.28, 0.58, smudgeNoise);
  const corner2 =
    smoothstep(0.14, 0.03, Math.hypot(hx - 0.27, hy + 0.135)) *
    smoothstep(0.32, 0.62, smudgeNoise);
  const corner3 =
    smoothstep(0.12, 0.02, Math.hypot(hx + 0.27, hy + 0.13)) *
    smoothstep(0.34, 0.64, smudgeNoise);
  fFlour = clamp(corner1 * 0.95 + corner2 * 0.82 + corner3 * 0.78, 0, 0.92);

  const vis = 1.0 - fFlour * 0.90;
  fER = emitR * vis;
  fEG = emitG * vis;
  fEB = emitB * vis;
}

// --- Warm Feature Film Lighting ---
const KEY_LEN = Math.hypot(-0.66, 0.62, 0.42);
const KEY_X = -0.66 / KEY_LEN;
const KEY_Y = 0.62 / KEY_LEN;
const KEY_Z = 0.42 / KEY_LEN;

const RIM_LEN = Math.hypot(-0.56, 0.48, -0.67);
const RIM_X = -0.56 / RIM_LEN;
const RIM_Y = 0.48 / RIM_LEN;
const RIM_Z = -0.67 / RIM_LEN;

let shr = 0;
let shg = 0;
let shb = 0;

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
): void {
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

  const n3 = mat === MAT_WALL ? 0.5 : fbm3(px * 4.5, py * 4.5, pz * 4.5);
  const nFine = mat === MAT_WALL ? 0.5 : noise3(px * 15.0, py * 15.0, pz * 15.0);

  if (mat === MAT_COUNTER) {
    // Rich warm honey-walnut butcher block counter
    const plankId = Math.floor(pz * 3.6);
    const grain = fbm2(px * 3.2 + plankId * 7.3, pz * 24.0);
    const seam = smoothstep(0.018, 0.0, Math.abs((((pz * 3.6) % 1) + 1) % 1 - 0.5) - 0.48);
    const tone = 0.78 + 0.32 * grain - seam * 0.28;
    ar = 0.34 * tone;
    ag = 0.175 * tone;
    ab = 0.075 * tone;
    rough = 0.34;
    specAmt = 0.32;

    // Seamless transition from thick snowy flour mound to feathered flour dust + cute robot footprints!
    const hM = flourMoundHeight(px, pz, false);
    const moundBlend = smoothstep(0.001, 0.018, hM);
    const distLeft = Math.hypot((px + 0.72) * 0.74, (pz - 0.44) * 0.92);
    const distMid = Math.hypot((px + 0.02) * 0.85, (pz - 0.52) * 1.12);
    const dustBase =
      Math.exp(-distLeft * distLeft * 1.0) * 0.95 +
      Math.exp(-distMid * distMid * 1.55) * 0.58;
    const dustPat = smoothstep(0.24, 0.66, dustBase + (n3 - 0.5) * 0.52 + (nFine - 0.5) * 0.24);

    // Cute snowy robot footprints on the warm dark wood counter!
    const fp1 = smoothstep(0.105, 0.062, Math.hypot((px + 0.26) * 1.15, (pz - 0.80) * 0.68));
    const fp2 = smoothstep(0.105, 0.062, Math.hypot((px - 0.20) * 1.15, (pz - 0.92) * 0.68));
    flourAmt = clamp(Math.max(moundBlend, Math.max(dustPat * 0.94, (fp1 + fp2) * 0.88)), 0, 0.98);
  } else if (mat === MAT_ROBOT_TEAL) {
    ar = 0.14;
    ag = 0.50;
    ab = 0.49;
    rough = 0.20;
    specAmt = 0.68;

    // Clear, charming powdery white flour dusting on robot's forehead, cheek, shoulders, hands & feet!
    const topDust = smoothstep(0.12, 0.75, ny) * smoothstep(0.28, 0.62, n3 + 0.18);
    const leftSplat = smoothstep(0.12, -0.46, px - ROB_X) * smoothstep(0.32, 0.66, n3 + 0.10);
    const headSplat =
      smoothstep(0.28, 0.05, Math.hypot(px - (ROB_X - 0.30), py - 1.62, pz - (ROB_Z + 0.24))) *
      smoothstep(0.24, 0.56, n3 + 0.12);
    const rightCheek =
      smoothstep(0.20, 0.04, Math.hypot(px - (ROB_X + 0.34), py - 1.32, pz - (ROB_Z + 0.22))) *
      smoothstep(0.30, 0.60, n3 + 0.08);
    const handDust = smoothstep(1.84, 2.12, py) * smoothstep(0.24, 0.58, n3 + 0.12) * 0.88;
    const footDust = smoothstep(0.22, 0.03, py) * smoothstep(0.24, 0.56, n3 + 0.10);
    flourAmt = clamp(
      topDust * 0.78 + leftSplat * 0.45 + headSplat * 0.95 + rightCheek * 0.75 + handDust + footDust * 0.80,
      0,
      0.94,
    );
  } else if (mat === MAT_ROBOT_CREAM) {
    ar = 0.85;
    ag = 0.78;
    ab = 0.64;
    rough = 0.26;
    specAmt = 0.45;
    const bezelFlour =
      smoothstep(0.24, 0.04, Math.hypot(px - (ROB_X - 0.26), py - 1.62, pz - (ROB_Z + 0.32))) *
      smoothstep(0.25, 0.58, n3 + 0.15);
    flourAmt = clamp(
      smoothstep(0.15, 0.78, ny) * smoothstep(0.32, 0.66, n3) * 0.75 + bezelFlour * 0.90,
      0,
      0.92,
    );
  } else if (mat === MAT_ROBOT_BRASS) {
    ar = 0.82;
    ag = 0.56;
    ab = 0.20;
    rough = 0.22;
    specAmt = 0.88;
    metallic = 0.78;
    flourAmt = clamp(smoothstep(0.28, 0.82, ny) * smoothstep(0.40, 0.70, n3) * 0.55, 0, 0.60);
  } else if (mat === MAT_ROBOT_DARK) {
    ar = 0.12;
    ag = 0.13;
    ab = 0.15;
    rough = 0.62;
    specAmt = 0.18;
    flourAmt = clamp(smoothstep(0.14, 0.02, py) * 0.72, 0, 0.78);
  } else if (mat === MAT_ROBOT_SCREEN) {
    toHeadLocal(px, py, pz);
    shadeRobotFace(hlx, hly);
    ar = fR;
    ag = fG;
    ab = fB;
    emitR = fER;
    emitG = fEG;
    emitB = fEB;
    rough = 0.07;
    specAmt = 0.92;
    flourAmt = fFlour;
  } else if (mat === MAT_APRON) {
    // Rich cozy terracotta-red & cream gingham kitchen apron with unmistakable white flour splatters!
    const sx = Math.sin((px - ROB_X) * 66) > 0.22 ? 1 : 0;
    const sy = Math.sin(py * 66) > 0.22 ? 1 : 0;
    const gham = (sx + sy) * 0.5;
    ar = mix(0.84, 0.64, gham);
    ag = mix(0.74, 0.19, gham);
    ab = mix(0.60, 0.14, gham);
    const pocketTop =
      smoothstep(0.011, 0.003, Math.abs(py - 0.625)) *
      smoothstep(0.152, 0.135, Math.abs(px - ROB_X));
    ar *= 1.0 - pocketTop * 0.28;
    ag *= 1.0 - pocketTop * 0.28;
    ab *= 1.0 - pocketTop * 0.28;
    rough = 0.86;
    specAmt = 0.05;

    // Prominent comedic white flour handprint & cloud smears on the apron!
    const splat1 = smoothstep(0.24, 0.05, Math.hypot(px - (ROB_X - 0.13), py - 0.60));
    const splat2 = smoothstep(0.19, 0.04, Math.hypot(px - (ROB_X + 0.06), py - 0.84));
    const splat3 = smoothstep(0.18, 0.04, Math.hypot(px - (ROB_X + 0.14), py - 0.48));
    const apronDust =
      (splat1 * 1.05 + splat2 * 0.88 + splat3 * 0.72 + 0.12) *
      smoothstep(0.22, 0.58, n3 + 0.18);
    flourAmt = clamp(apronDust, 0, 0.95);
  } else if (mat === MAT_APRON_STRAP) {
    ar = 0.64;
    ag = 0.19;
    ab = 0.14;
    rough = 0.82;
    specAmt = 0.06;
    flourAmt = clamp(smoothstep(0.32, 0.68, n3) * 0.45, 0, 0.52);
  } else if (mat === MAT_CHEF_HAT) {
    ar = 0.96;
    ag = 0.94;
    ab = 0.90;
    rough = 0.78;
    specAmt = 0.10;
  } else if (mat === MAT_BOARD) {
    toBoardLocal(px, py, pz);
    const grain = fbm2(blx * 2.8, blz * 18.0);
    const t = 0.78 + 0.34 * grain;
    ar = 0.48 * t;
    ag = 0.27 * t;
    ab = 0.12 * t;
    rough = 0.48;
    specAmt = 0.22;
    flourAmt = clamp(smoothstep(0.25, 0.78, ny) * smoothstep(0.26, 0.65, n3 + 0.15) * 0.82, 0, 0.88);
  } else if (mat === MAT_LOAF_CRUST) {
    // Rich, golden-mahogany artisan sourdough crust with crispy caramelized ear & curved flour rings!
    toBoardLocal(px, py, pz);
    const bx = blx;
    const by = bly;
    const bz = blz;
    const hNorm = clamp((by - 0.05) / 0.62, 0, 1);
    const bakeGrad = smoothstep(0.05, 0.84, hNorm + (n3 - 0.5) * 0.22);
    ar = mix(0.68, 0.30, bakeGrad);
    ag = mix(0.37, 0.12, bakeGrad);
    ab = mix(0.11, 0.032, bakeGrad);

    // Toasted caramelized crust right along the flared ear lip
    const sx = bx + 0.20;
    const sy = by - 0.475;
    const slashU = sx * 0.82 + sy * 0.57;
    const slashV = -sx * 0.57 + sy * 0.82;
    const slashCurve = slashV - 0.055 * Math.sin(slashU * 4.6);
    const earChar =
      Math.exp(-Math.pow((slashCurve - 0.072) / 0.044, 2)) *
      smoothstep(0.39, 0.22, Math.abs(slashU)) *
      smoothstep(0.04, 0.22, bz);
    ar = mix(ar, 0.18, earChar * 0.72);
    ag = mix(ag, 0.065, earChar * 0.72);
    ab = mix(ab, 0.020, earChar * 0.72);

    const blister = smoothstep(0.66, 0.82, nFine);
    ar *= 1.0 - blister * 0.28;
    ag *= 1.0 - blister * 0.34;
    ab *= 1.0 - blister * 0.38;
    rough = 0.54;
    specAmt = 0.22;

    // Distinct curved artisan banneton flour rings (warping with the hilarious right-side slump!)
    const ringDist = Math.hypot((bx + 0.20) * 0.92, (by - 0.14) * 1.05 + bz * 0.35) * 27.0 + n3 * 3.4;
    const rings = smoothstep(0.32, 0.82, Math.sin(ringDist) * 0.5 + 0.5);
    const notOnEar = 1.0 - earChar * 0.92;
    const flourCrust =
      smoothstep(-0.05, 0.65, ny * 0.7 + nz * 0.45) *
      (rings * 0.58 + smoothstep(0.46, 0.76, n3) * 0.40) *
      notOnEar;
    flourAmt = clamp(flourCrust * 0.70, 0, 0.72);
  } else if (mat === MAT_LOAF_CRUMB) {
    // Warm, appetizing golden-wheat open sourdough belly inside the score cut!
    const pore = smoothstep(0.30, 0.68, nFine);
    const deepPore = smoothstep(0.70, 0.88, noise3(px * 28, py * 28, pz * 28));
    ar = mix(0.95, 0.76, pore) * (1.0 - deepPore * 0.22);
    ag = mix(0.76, 0.52, pore) * (1.0 - deepPore * 0.26);
    ab = mix(0.40, 0.21, pore) * (1.0 - deepPore * 0.30);
    rough = 0.86;
    specAmt = 0.06;
  } else if (mat === MAT_FLOUR_MOUND) {
    ar = 0.97;
    ag = 0.95;
    ab = 0.91;
    rough = 0.94;
    specAmt = 0.04;
  } else if (mat === MAT_FLOUR_BAG) {
    // Warm tan kraft paper flour sack with bold vintage crimson-red & navy printed band!
    const bx0 = px - BAG_X;
    const bz0 = pz - BAG_Z;
    const lx = bx0 * BAG_COS - bz0 * BAG_SIN;
    const lz = bx0 * BAG_SIN + bz0 * BAG_COS;
    const paperGrain = 0.92 + 0.16 * nFine;
    ar = 0.76 * paperGrain;
    ag = 0.58 * paperGrain;
    ab = 0.37 * paperGrain;

    const redBand = smoothstep(0.115, 0.095, Math.abs(lx + 0.02));
    const creamInner = smoothstep(0.068, 0.054, Math.abs(lx + 0.02));
    const emblem = smoothstep(0.055, 0.042, Math.hypot(lx + 0.02, (py - BAG_Y - 0.03) * 1.1));
    ar = mix(ar, 0.66, redBand);
    ag = mix(ag, 0.15, redBand);
    ab = mix(ab, 0.12, redBand);
    ar = mix(ar, 0.92, creamInner);
    ag = mix(ag, 0.85, creamInner);
    ab = mix(ab, 0.72, creamInner);
    ar = mix(ar, 0.15, emblem * smoothstep(0.05, 0.15, lz));
    ag = mix(ag, 0.28, emblem * smoothstep(0.05, 0.15, lz));
    ab = mix(ab, 0.44, emblem * smoothstep(0.05, 0.15, lz));

    rough = 0.86;
    specAmt = 0.05;
    flourAmt = clamp(
      smoothstep(0.08, 0.34, lx) * 0.88 + smoothstep(0.3, 0.85, ny) * smoothstep(0.35, 0.68, n3) * 0.48,
      0,
      0.90,
    );
  } else if (mat === MAT_BOWL) {
    ar = 0.76;
    ag = 0.34;
    ab = 0.20;
    rough = 0.20;
    specAmt = 0.65;
    flourAmt = clamp(smoothstep(0.4, 0.9, ny) * smoothstep(0.45, 0.74, n3) * 0.42, 0, 0.5);
  } else if (mat === MAT_COPPER) {
    ar = 0.82;
    ag = 0.43;
    ab = 0.22;
    rough = 0.22;
    specAmt = 0.88;
    metallic = 0.82;
  } else if (mat === MAT_HERB) {
    ar = 0.22;
    ag = 0.44;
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
    flourAmt = clamp(smoothstep(0.25, 0.85, ny) * smoothstep(0.32, 0.65, n3) * 0.52, 0, 0.62);
  } else if (mat === MAT_WALL) {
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
      const sunGrad = clamp(1.0 - Math.hypot(winX + 0.12, winY - 0.12) * 0.38, 0.65, 1.0);
      shr = 1.65 * sunGrad;
      shg = 1.28 * sunGrad;
      shb = 0.76 * sunGrad;
      return;
    } else if (frame) {
      ar = 0.46;
      ag = 0.34;
      ab = 0.24;
      rough = 0.55;
      specAmt = 0.14;
    } else if (py < 1.28) {
      const tx = px * 2.4 + (Math.floor(py * 4.8) % 2) * 0.5;
      const ty = py * 4.8;
      const fx = Math.abs((((tx % 1) + 1) % 1) - 0.5);
      const fy = Math.abs((((ty % 1) + 1) % 1) - 0.5);
      const grout = smoothstep(0.45, 0.485, Math.max(fx, fy));
      const tileTint = 0.94 + 0.08 * hash3(Math.floor(tx), Math.floor(ty), 1);
      const wallSun = 0.62 + 0.50 * Math.exp(-Math.pow((px + 0.85) * 0.55, 2));
      ar = mix(0.56 * tileTint, 0.38, grout) * wallSun;
      ag = mix(0.45 * tileTint, 0.31, grout) * wallSun;
      ab = mix(0.34 * tileTint, 0.24, grout) * wallSun;
      rough = 0.32;
      specAmt = 0.24;
    } else {
      const wallSun = Math.exp(-Math.pow(Math.hypot((px + 0.85) * 0.58, (py - 2.1) * 0.62), 2));
      ar = mix(0.24, 0.58, wallSun);
      ag = mix(0.26, 0.48, wallSun);
      ab = mix(0.22, 0.33, wallSun);
      rough = 0.88;
      specAmt = 0.04;
    }
  }

  if (flourAmt > 0.001) {
    ar = mix(ar, 0.97, flourAmt);
    ag = mix(ag, 0.95, flourAmt);
    ab = mix(ab, 0.91, flourAmt);
    rough = mix(rough, 0.93, flourAmt);
    specAmt *= 1.0 - flourAmt * 0.86;
    metallic *= 1.0 - flourAmt;
  }

  // Physically-inspired warm Pixar lighting
  let ao = mat === MAT_WALL ? 0.90 : calcAO(px, py, pz, nx, ny, nz, cR, cL, cP);
  // Keep open golden bread crumb warmly lit inside the score cut!
  if (mat === MAT_LOAF_CRUMB) ao = Math.max(ao, 0.72);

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
  const softShadow =
    mat === MAT_CHEF_HAT
      ? mix(0.48, 1.0, shadow)
      : mat === MAT_LOAF_CRUMB
        ? mix(0.55, 1.0, shadow)
        : shadow;
  const keyInt = ndl * softShadow;

  let sss = 0.0;
  if (
    mat === MAT_LOAF_CRUST ||
    mat === MAT_LOAF_CRUMB ||
    mat === MAT_FLOUR_MOUND ||
    mat === MAT_APRON ||
    mat === MAT_CHEF_HAT
  ) {
    const wrap = clamp((nx * KEY_X + ny * KEY_Y + nz * KEY_Z + 0.50) / 1.50, 0, 1);
    sss = wrap * (0.40 + 0.60 * softShadow) * (mat === MAT_LOAF_CRUMB ? 0.42 : 0.28);
  }

  const hx = KEY_X + vx;
  const hy = KEY_Y + vy;
  const hz = KEY_Z + vz;
  const hInv = 1.0 / (Math.sqrt(hx * hx + hy * hy + hz * hz) || 1);
  const ndh = Math.max(0, (nx * hx + ny * hy + nz * hz) * hInv);
  const shininess = mix(115, 7, rough * rough);
  const spec = Math.pow(ndh, shininess) * specAmt * softShadow * (0.4 + 0.6 * ndl);

  const ndv = Math.max(0, nx * vx + ny * vy + nz * vz);
  const fresnel = Math.pow(1.0 - ndv, 2.9);
  const rimAlign = clamp(nx * RIM_X + ny * RIM_Y + nz * RIM_Z + 0.42, 0, 1);
  const rim = fresnel * rimAlign * (mat === MAT_WALL ? 0.0 : 0.90) * ao;

  const fillNdl = clamp(nx * 0.65 + ny * 0.45 + nz * 0.55, 0, 1);
  const bounce = clamp(-ny * 0.65 + 0.35, 0, 1) * smoothstep(2.4, 0.0, py) * 0.34;

  const specTintR = mix(1.0, ar, metallic);
  const specTintG = mix(0.94, ag, metallic);
  const specTintB = mix(0.82, ab, metallic);

  const fillR = mat === MAT_LOAF_CRUMB ? 0.48 : 0.22;
  const fillG = mat === MAT_LOAF_CRUMB ? 0.36 : 0.27;
  const fillB = mat === MAT_LOAF_CRUMB ? 0.16 : 0.38;

  const diffR =
    ar * (keyInt * 1.58 + fillNdl * fillR * ao + bounce * 0.65 * ao + (mat === MAT_LOAF_CRUMB ? 0.28 : 0.14) * ao);
  const diffG =
    ag * (keyInt * 1.28 + fillNdl * fillG * ao + bounce * 0.38 * ao + (mat === MAT_LOAF_CRUMB ? 0.22 : 0.13) * ao);
  const diffB =
    ab * (keyInt * 0.90 + fillNdl * fillB * ao + bounce * 0.18 * ao + (mat === MAT_LOAF_CRUMB ? 0.10 : 0.15) * ao);

  let colR = diffR + sss * 0.88 * ar + spec * 1.50 * specTintR + rim * 1.35 + emitR;
  let colG = diffG + sss * 0.54 * ag + spec * 1.28 * specTintG + rim * 1.00 + emitG;
  let colB = diffB + sss * 0.24 * ab + spec * 0.90 * specTintB + rim * 0.48 + emitB;

  if (mat === MAT_WALL || pz < -1.45) {
    const haze = smoothstep(-0.9, -2.15, pz) * 0.16;
    colR = mix(colR, 0.52, haze);
    colG = mix(colG, 0.39, haze);
    colB = mix(colB, 0.26, haze);
  }

  shr = colR;
  shg = colG;
  shb = colB;
}

// --- Heroic Pixar Camera Setup (generous balanced framing around robot + lopsided loaf + props!) ---
const CAM_X = 0.02;
const CAM_Y = 1.44;
const CAM_Z = 4.48;
const TARGET_X = 0.02;
const TARGET_Y = 1.44;
const TARGET_Z = 0.15;
const FOCAL = 2.26;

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

let trR = 0;
let trG = 0;
let trB = 0;
let trT = 0;
let trMat = 0;

function traceRay(u: number, v: number): void {
  const rx = FWD_X * FOCAL + RIGHT_X * u + UP_X * v;
  const ry = FWD_Y * FOCAL + RIGHT_Y * u + UP_Y * v;
  const rz = FWD_Z * FOCAL + RIGHT_Z * u + UP_Z * v;
  const invR = 1.0 / Math.sqrt(rx * rx + ry * ry + rz * rz);
  const dx = rx * invR;
  const dy = ry * invR;
  const dz = rz * invR;

  const checkRobot = raySphereHit(CAM_X, CAM_Y, CAM_Z, dx, dy, dz, ROB_X, 1.15, ROB_Z, 1.36);
  const checkLoaf = raySphereHit(CAM_X, CAM_Y, CAM_Z, dx, dy, dz, BOARD_CX, BOARD_CY + 0.34, BOARD_CZ, 1.38);
  const checkProps = raySphereHit(CAM_X, CAM_Y, CAM_Z, dx, dy, dz, 0.0, 0.25, 0.42, 2.02);

  let t = 1.5;
  const maxT = 9.6;
  let mHit = 0;

  if (!checkRobot && !checkLoaf && !checkProps) {
    let tHit = maxT;
    if (dy < -1e-4) {
      const tc = -CAM_Y / dy;
      if (tc > 0 && tc < tHit) {
        tHit = tc;
        mHit = MAT_COUNTER;
      }
    }
    if (dz < -1e-4) {
      const tw = (-2.15 - CAM_Z) / dz;
      if (tw > 0 && tw < tHit) {
        tHit = tw;
        mHit = MAT_WALL;
      }
    }
    if (mHit === MAT_WALL && CAM_Y + dy * tHit > 1.72 && CAM_X + dx * tHit > 0.15) {
      t = Math.max(1.5, (-1.45 - CAM_Z) / dz);
      mHit = 0;
    } else if (mHit === MAT_COUNTER && CAM_X + dx * tHit < 1.15 && CAM_Z + dz * tHit < 1.75) {
      t = Math.max(1.5, tHit - 0.35);
      mHit = 0;
    } else {
      t = tHit;
    }
  }

  if (mHit === 0) {
    for (let i = 0; i < 72; i++) {
      const px = CAM_X + dx * t;
      const py = CAM_Y + dy * t;
      const pz = CAM_Z + dz * t;
      mapScene(px, py, pz, checkRobot, checkLoaf, checkProps, true);
      if (hitD < 0.0015) {
        mHit = hitMat;
        break;
      }
      t += hitD * 0.94;
      if (t > maxT) break;
    }
  }

  if (mHit === 0) {
    trR = 0.45;
    trG = 0.36;
    trB = 0.26;
    trT = maxT;
    trMat = 0;
    return;
  }

  const px = CAM_X + dx * t;
  const py = CAM_Y + dy * t;
  const pz = CAM_Z + dz * t;

  if (mHit === MAT_COUNTER && py < 0.002 && !checkProps) {
    gnx = 0;
    gny = 1;
    gnz = 0;
  } else if (mHit === MAT_WALL && pz < -2.13) {
    gnx = 0;
    gny = 0;
    gnz = 1;
  } else {
    calcNormal(px, py, pz, checkRobot, checkLoaf, checkProps);
  }

  shadeHit(px, py, pz, gnx, gny, gnz, -dx, -dy, -dz, mHit, checkRobot, checkLoaf, checkProps);
  trR = shr;
  trG = shg;
  trB = shb;
  trT = t;
  trMat = mHit;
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
  // 1. Creamy Depth-of-Field blur on the background wall & shelf ONLY (depth > 5.45)
  const bgR = new Float32Array(WIDTH * HEIGHT);
  const bgG = new Float32Array(WIDTH * HEIGHT);
  const bgB = new Float32Array(WIDTH * HEIGHT);

  const rad = 10;
  for (let y = 0; y < HEIGHT; y++) {
    const row = y * WIDTH;
    for (let x = 0; x < WIDTH; x++) {
      const idx = row + x;
      if (depthBuf[idx] < 5.45) {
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
        if (depthBuf[j] >= 5.45) {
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
      if (depthBuf[idx] < 5.45) continue;
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let wSum = 0;
      for (let dy = -rad; dy <= rad; dy += 2) {
        const yy = clamp(y + dy, 0, HEIGHT - 1);
        const j = yy * WIDTH + x;
        if (depthBuf[j] >= 5.45) {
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
    { x: -0.44, y: -0.34, rx: 0.36, ry: 0.24, alpha: 0.56, depthMax: 4.3, warmth: 1.0 },
    { x: -0.62, y: -0.46, rx: 0.32, ry: 0.22, alpha: 0.54, depthMax: 3.85, warmth: 0.96 },
    { x: -0.22, y: -0.14, rx: 0.38, ry: 0.28, alpha: 0.42, depthMax: 4.45, warmth: 1.0 },
    { x: 0.24, y: -0.18, rx: 0.36, ry: 0.24, alpha: 0.34, depthMax: 4.45, warmth: 0.94 },
    { x: 0.04, y: 0.14, rx: 0.42, ry: 0.26, alpha: 0.24, depthMax: 4.55, warmth: 1.0 },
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

      // A. Warm golden morning sunbeam
      const beamCoord = u * 0.58 + v * 0.81;
      const beamMain = Math.exp(-Math.pow((beamCoord - 0.06) / 0.42, 2));
      const beamRay1 = Math.exp(-Math.pow((beamCoord - 0.24) / 0.13, 2)) * 0.52;
      const beamRay2 = Math.exp(-Math.pow((beamCoord + 0.14) / 0.14, 2)) * 0.42;
      const beamFalloff = smoothstep(0.95, -0.92, u) * smoothstep(-0.88, 0.72, v);
      const beamVal = (beamMain * 0.55 + beamRay1 + beamRay2) * beamFalloff * 0.22;
      r += beamVal * 1.25;
      g += beamVal * 0.88;
      b += beamVal * 0.38;

      // B. Background golden bokeh
      if (depth > 5.35) {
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

      // C. Billowing sunlit volumetric flour clouds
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

      // D. Warm steam wisps rising from freshly baked sourdough
      if (v > 0.48 && v < 0.96 && u > -0.36 && u < 0.42) {
        for (let s = 0; s < 3; s++) {
          const baseX = -0.14 + s * 0.17;
          const sy = (v - 0.50) / 0.44;
          if (sy > 0 && sy < 1) {
            const waveX = baseX + Math.sin(sy * 7.2 + s * 2.2) * 0.045;
            const dSteam = Math.abs(u - waveX) / (0.022 + sy * 0.048);
            if (dSteam < 1.0) {
              const stA = (1.0 - dSteam * dSteam) * Math.sin(sy * Math.PI) * 0.17;
              r = mix(r, 1.12, stA);
              g = mix(g, 1.02, stA);
              b = mix(b, 0.88, stA);
            }
          }
        }
      }

      // E. Soft bloom on glowing visor eyes
      if (matBuf[idx] === MAT_ROBOT_SCREEN) {
        const excess = Math.max(0, Math.max(r, g) - 0.90);
        r += excess * 0.16;
        g += excess * 0.12;
        b += excess * 0.04;
      }

      // F. Warm cinematic vignette
      const vigR = Math.hypot(u * 0.86, v * 0.86);
      const vig = 1.0 - smoothstep(0.56, 1.32, vigR) * 0.35;
      r *= vig * 1.05;
      g *= vig * 1.02;
      b *= vig * 0.97;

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
        if (!m.fg && depthBuf[idx] < 4.6) continue;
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

  for (let py = 0; py < HEIGHT; py++) {
    const v = 1.0 - ((py + 0.5) / HEIGHT) * 2.0;
    const row = py * WIDTH;
    for (let px = 0; px < WIDTH; px++) {
      const u = ((px + 0.5) / WIDTH) * 2.0 - 1.0;
      traceRay(u, v);
      const idx = row + px;
      hdrR[idx] = trR;
      hdrG[idx] = trG;
      hdrB[idx] = trB;
      depthBuf[idx] = trT;
      matBuf[idx] = trMat;
    }
  }

  // Adaptive 4x supersampling on silhouettes, material boundaries & visor edges
  const du = 2.0 / WIDTH;
  const dv = 2.0 / HEIGHT;
  const ox = [-0.25, 0.25, -0.25, 0.25];
  const oy = [-0.25, -0.25, 0.25, 0.25];

  for (let py = 1; py < HEIGHT - 1; py++) {
    const row = py * WIDTH;
    for (let px = 1; px < WIDTH - 1; px++) {
      const idx = row + px;
      const m = matBuf[idx];
      const d = depthBuf[idx];
      const isEdge =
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
        traceRay(u0 + ox[k] * du, v0 + oy[k] * dv);
        sr += trR;
        sg += trG;
        sb += trB;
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
