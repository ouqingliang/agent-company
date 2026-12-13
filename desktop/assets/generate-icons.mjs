import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// CRC32 table for valid PNG encoding (zero external dependencies)
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// Package multiple PNGs into a standard Windows multi-resolution .ICO file (Vista+ PNG-in-ICO)
export function encodeIco(pngBuffersWithSizes) {
  const count = pngBuffersWithSizes.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = icon
  header.writeUInt16LE(count, 4);

  const entries = [];
  let offset = 6 + count * 16;
  for (const { size, png } of pngBuffersWithSizes) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4); // planes
    entry.writeUInt16LE(32, 6); // bpp
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += png.length;
  }

  return Buffer.concat([header, ...entries, ...pngBuffersWithSizes.map((x) => x.png)]);
}

function clamp(v, min = 0, max = 1) {
  return v < min ? min : v > max ? max : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function sdRoundedBox(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay || 1));
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function blendPixel(buf, idx, r, g, b, a) {
  const alpha = clamp(a);
  if (alpha <= 0) return;
  const dr = buf[idx] / 255;
  const dg = buf[idx + 1] / 255;
  const db = buf[idx + 2] / 255;
  const da = buf[idx + 3] / 255;
  const outA = alpha + da * (1 - alpha);
  if (outA <= 1e-6) return;
  const outR = (r * alpha + dr * da * (1 - alpha)) / outA;
  const outG = (g * alpha + dg * da * (1 - alpha)) / outA;
  const outB = (b * alpha + db * da * (1 - alpha)) / outA;
  buf[idx] = Math.round(clamp(outR) * 255);
  buf[idx + 1] = Math.round(clamp(outG) * 255);
  buf[idx + 2] = Math.round(clamp(outB) * 255);
  buf[idx + 3] = Math.round(clamp(outA) * 255);
}

/**
 * Renders the Agent Company brand mark:
 * Deep obsidian rounded-square badge with subtle indigo-cyan gradient,
 * glowing autonomous agent hierarchy emblem (apex CEO node + 3 T2 nodes + orbital ring),
 * and optional alert notification badge dot.
 */
export function renderAppIconRgba(size, { alertDot = false, alertColor = [0.96, 0.62, 0.04] } = {}) {
  const buf = Buffer.alloc(size * size * 4);
  const aa = 1.6 / size;

  // Emblem node coordinates in normalized [-1, 1] space
  const apex = [0, -0.37];
  const leftNode = [-0.38, 0.28];
  const midNode = [0, 0.36];
  const rightNode = [0.38, 0.28];
  const edges = [
    [apex, leftNode],
    [apex, midNode],
    [apex, rightNode],
    [leftNode, midNode],
    [midNode, rightNode],
  ];

  for (let y = 0; y < size; y++) {
    const ny = ((y + 0.5) / size) * 2 - 1;
    for (let x = 0; x < size; x++) {
      const nx = ((x + 0.5) / size) * 2 - 1;
      const idx = (y * size + x) * 4;

      // 1. Rounded square base
      const dBox = sdRoundedBox(nx, ny, 0.88, 0.88, 0.38);
      const boxAlpha = 1 - smoothstep(-aa, aa, dBox);
      if (boxAlpha > 0) {
        // Rich dark indigo gradient
        const grad = clamp((nx * 0.45 + ny * 0.65 + 1) * 0.5);
        const r = 0.09 + (0.16 - 0.09) * (1 - grad) + 0.05 * Math.max(0, 1 - Math.hypot(nx + 0.3, ny + 0.4));
        const g = 0.11 + (0.19 - 0.11) * (1 - grad) + 0.07 * Math.max(0, 1 - Math.hypot(nx + 0.3, ny + 0.4));
        const b = 0.20 + (0.38 - 0.20) * (1 - grad) + 0.18 * Math.max(0, 1 - Math.hypot(nx - 0.2, ny + 0.3));
        blendPixel(buf, idx, r, g, b, boxAlpha);

        // Crisp glowing inner border
        const borderBand = Math.abs(dBox + 0.035);
        const borderAlpha = (1 - smoothstep(0.008, 0.028 + aa, borderBand)) * boxAlpha * 0.65;
        if (borderAlpha > 0) {
          const bGrad = clamp((nx - ny + 1) * 0.5);
          blendPixel(buf, idx, 0.39 * (1 - bGrad) + 0.02 * bGrad, 0.40 * (1 - bGrad) + 0.71 * bGrad, 0.95 * (1 - bGrad) + 0.83 * bGrad, borderAlpha);
        }

        // Subtle radial ambient glow behind emblem
        const glowDist = Math.hypot(nx, ny + 0.05);
        const glow = Math.exp(-glowDist * glowDist * 3.8) * 0.32 * boxAlpha;
        blendPixel(buf, idx, 0.39, 0.40, 0.95, glow);

        // 2. Orbital precision ring
        const ringDist = Math.abs(Math.hypot(nx, ny - 0.02) - 0.56);
        const ringAlpha = (1 - smoothstep(0.015, 0.032 + aa, ringDist)) * 0.28 * boxAlpha;
        if (ringAlpha > 0) {
          blendPixel(buf, idx, 0.40, 0.85, 0.96, ringAlpha);
        }

        // 3. Hierarchy connecting beams
        for (const [a, bPt] of edges) {
          const dSeg = sdSegment(nx, ny, a[0], a[1], bPt[0], bPt[1]);
          const lineA = (1 - smoothstep(0.032, 0.048 + aa, dSeg)) * 0.92 * boxAlpha;
          if (lineA > 0) {
            blendPixel(buf, idx, 0.62, 0.72, 0.99, lineA);
          }
        }

        // 4. Lower T2 nodes (emerald/cyan)
        for (const [cx, cy] of [leftNode, midNode, rightNode]) {
          const d = Math.hypot(nx - cx, ny - cy);
          const outer = (1 - smoothstep(0.115, 0.135 + aa, d)) * boxAlpha;
          if (outer > 0) blendPixel(buf, idx, 0.06, 0.73, 0.51, outer);
          const core = (1 - smoothstep(0.055, 0.075 + aa, d)) * boxAlpha;
          if (core > 0) blendPixel(buf, idx, 0.86, 0.99, 0.94, core);
        }

        // 5. Apex CEO node (bright indigo-white crown core)
        {
          const d = Math.hypot(nx - apex[0], ny - apex[1]);
          const halo = (1 - smoothstep(0.16, 0.24 + aa, d)) * 0.45 * boxAlpha;
          if (halo > 0) blendPixel(buf, idx, 0.50, 0.55, 1.0, halo);
          const body = (1 - smoothstep(0.155, 0.175 + aa, d)) * boxAlpha;
          if (body > 0) blendPixel(buf, idx, 0.46, 0.50, 0.98, body);
          const core = (1 - smoothstep(0.075, 0.095 + aa, d)) * boxAlpha;
          if (core > 0) blendPixel(buf, idx, 0.97, 0.98, 1.0, core);
        }
      }

      // 6. Optional alert badge dot (top-right corner)
      if (alertDot) {
        const dx = nx - 0.58;
        const dy = ny + 0.58;
        const dDot = Math.hypot(dx, dy);
        const rim = 1 - smoothstep(0.32, 0.36 + aa, dDot);
        if (rim > 0) blendPixel(buf, idx, 0.04, 0.05, 0.08, rim);
        const fill = 1 - smoothstep(0.24, 0.28 + aa, dDot);
        if (fill > 0) blendPixel(buf, idx, alertColor[0], alertColor[1], alertColor[2], fill);
      }
    }
  }

  return buf;
}

export function renderOverlayBadgeRgba(size = 16, urgent = false) {
  const buf = Buffer.alloc(size * size * 4);
  const aa = 2.0 / size;
  const col = urgent ? [0.94, 0.27, 0.27] : [0.96, 0.62, 0.04];
  for (let y = 0; y < size; y++) {
    const ny = ((y + 0.5) / size) * 2 - 1;
    for (let x = 0; x < size; x++) {
      const nx = ((x + 0.5) / size) * 2 - 1;
      const idx = (y * size + x) * 4;
      const d = Math.hypot(nx, ny);
      const border = 1 - smoothstep(0.84, 0.94 + aa, d);
      if (border > 0) blendPixel(buf, idx, 0.07, 0.09, 0.13, border);
      const fill = 1 - smoothstep(0.68, 0.78 + aa, d);
      if (fill > 0) blendPixel(buf, idx, col[0], col[1], col[2], fill);
      const dot = 1 - smoothstep(0.20, 0.30 + aa, d);
      if (dot > 0) blendPixel(buf, idx, 1.0, 1.0, 1.0, dot);
    }
  }
  return buf;
}

export function generateAllIcons(outDir = __dirname) {
  fs.mkdirSync(outDir, { recursive: true });

  const appPng256 = encodePng(256, 256, renderAppIconRgba(256));
  fs.writeFileSync(path.join(outDir, "app-icon.png"), appPng256);

  const icoSizes = [16, 24, 32, 48, 64, 128, 256];
  const icoParts = icoSizes.map((size) => ({
    size,
    png: size === 256 ? appPng256 : encodePng(size, size, renderAppIconRgba(size)),
  }));
  fs.writeFileSync(path.join(outDir, "app-icon.ico"), encodeIco(icoParts));

  const trayNormal = encodePng(32, 32, renderAppIconRgba(32));
  fs.writeFileSync(path.join(outDir, "tray-icon.png"), trayNormal);

  const trayAlert = encodePng(32, 32, renderAppIconRgba(32, { alertDot: true, alertColor: [0.96, 0.62, 0.04] }));
  fs.writeFileSync(path.join(outDir, "tray-alert.png"), trayAlert);

  const trayUrgent = encodePng(32, 32, renderAppIconRgba(32, { alertDot: true, alertColor: [0.94, 0.27, 0.27] }));
  fs.writeFileSync(path.join(outDir, "tray-urgent.png"), trayUrgent);

  const overlayPending = encodePng(16, 16, renderOverlayBadgeRgba(16, false));
  fs.writeFileSync(path.join(outDir, "overlay-pending.png"), overlayPending);

  const overlayUrgent = encodePng(16, 16, renderOverlayBadgeRgba(16, true));
  fs.writeFileSync(path.join(outDir, "overlay-urgent.png"), overlayUrgent);

  return {
    appIconPng: path.join(outDir, "app-icon.png"),
    appIconIco: path.join(outDir, "app-icon.ico"),
    trayIconPng: path.join(outDir, "tray-icon.png"),
    trayAlertPng: path.join(outDir, "tray-alert.png"),
    trayUrgentPng: path.join(outDir, "tray-urgent.png"),
    overlayPendingPng: path.join(outDir, "overlay-pending.png"),
    overlayUrgentPng: path.join(outDir, "overlay-urgent.png"),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = generateAllIcons(__dirname);
  console.log("[Icons] Generated desktop icons:", Object.values(out).map((p) => path.basename(p)).join(", "));
}
