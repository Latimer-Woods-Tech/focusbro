#!/usr/bin/env node
/**
 * Compose Apple App Store 6.9"/6.7" iPhone screenshots (1290x2796, RGB, no alpha)
 * from the verified real product captures in mobile/store/graphics/phone/.
 *
 * Usage: node mobile/store/make-ios-screenshots.mjs
 */
import { mkdirSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(__dirname, 'graphics/phone');
const OUT_DIR = resolve(__dirname, 'graphics/ios-6.9');

const WIDTH = 1290;
const HEIGHT = 2796;
const BG = { r: 10, g: 14, b: 39 }; // #0a0e27 (FocusBro shell ground)

export const MAX_HEADLINE_CHARS = 26;
export const MAX_SUB_CHARS = 48;

// 6-slide narrative approved in FocusBro iOS confab (zero prices, Pro, AI, or medical claims)
export const SLIDES = [
  {
    src: '01-give-your-word.png',
    out: '01-give-your-word.png',
    eyebrow: 'FOCUSBRO',
    headline: 'Give one word and a time',
    sub: 'You were never in trouble here.',
  },
  {
    src: '02-your-words.png',
    out: '02-your-words.png',
    eyebrow: 'ON-TIME CHECK-INS',
    headline: 'A warm nudge right then',
    sub: 'Scheduled on your phone, even offline.',
  },
  {
    src: '04-focus-timer.png',
    out: '03-focus-timer.png',
    eyebrow: 'FOCUS BLOCKS',
    headline: '25-minute calm sprints',
    sub: 'Screen stays awake. Sounds fade at break.',
  },
  {
    src: '05-sounds.png',
    out: '04-sounds.png',
    eyebrow: 'BACKGROUND AUDIO',
    headline: 'Sounds that keep playing',
    sub: 'Rain, café, and Focus Radio with screen off.',
  },
  {
    src: '03-momentum.png',
    out: '05-momentum.png',
    eyebrow: 'QUIET PROOF',
    headline: 'Count the words you keep',
    sub: 'No streak guilt. Just your two-week momentum.',
  },
  {
    src: '07-breathing.png',
    out: '06-breathing.png',
    eyebrow: 'WHEN YOU NEED A RESET',
    headline: 'Breathing & grounding',
    sub: 'Box, 4-7-8, and 5-4-3-2-1 resets in one tap.',
  },
];

function escapeXml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function makeHeaderSvg({ eyebrow, headline, sub }) {
  if (headline.length > MAX_HEADLINE_CHARS) {
    throw new Error(`Headline exceeds ${MAX_HEADLINE_CHARS} chars (would clip on 1290px canvas): "${headline}"`);
  }
  if (sub.length > MAX_SUB_CHARS) {
    throw new Error(`Subtitle exceeds ${MAX_SUB_CHARS} chars (would clip on 1290px canvas): "${sub}"`);
  }
  return Buffer.from(`
    <svg width="${WIDTH}" height="520" xmlns="http://www.w3.org/2000/svg">
      <rect width="100%" height="100%" fill="#0a0e27"/>
      <text x="645" y="130" text-anchor="middle" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" font-size="34" font-weight="700" letter-spacing="6" fill="#14b8a6">${escapeXml(eyebrow)}</text>
      <text x="645" y="245" text-anchor="middle" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" font-size="64" font-weight="700" fill="#f8fafc">${escapeXml(headline)}</text>
      <text x="645" y="330" text-anchor="middle" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" font-size="36" font-weight="400" fill="#cbd5e1">${escapeXml(sub)}</text>
    </svg>
  `);
}

function makeRoundedMask(w, h, r) {
  return Buffer.from(`
    <svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg">
      <rect x="0" y="0" width="${w}" height="${h}" rx="${r}" ry="${r}" fill="#ffffff"/>
    </svg>
  `);
}

function makeBezelSvg(w, h, r) {
  return Buffer.from(`
    <svg width="${w + 16}" height="${h + 16}" xmlns="http://www.w3.org/2000/svg">
      <rect x="4" y="4" width="${w + 8}" height="${h + 8}" rx="${r + 6}" ry="${r + 6}" fill="none" stroke="#334155" stroke-width="6"/>
    </svg>
  `);
}

export async function generateAll() {
  mkdirSync(OUT_DIR, { recursive: true });
  const shotW = 1130;
  const shotH = 2009; // exact 9:16 proportion of 1080x1920
  const shotX = Math.round((WIDTH - shotW) / 2);
  const shotY = 520;
  const radius = 56;
  const mask = makeRoundedMask(shotW, shotH, radius);
  const bezel = makeBezelSvg(shotW, shotH, radius);

  const outputs = [];
  for (const slide of SLIDES) {
    const srcPath = resolve(SRC_DIR, slide.src);
    if (!existsSync(srcPath)) {
      throw new Error(`Missing source screenshot: ${srcPath}`);
    }
    const framedShot = await sharp(srcPath)
      .resize(shotW, shotH, { fit: 'cover' })
      .composite([{ input: mask, blend: 'dest-in' }])
      .png()
      .toBuffer();

    const outPath = resolve(OUT_DIR, slide.out);
    await sharp({
      create: { width: WIDTH, height: HEIGHT, channels: 3, background: BG },
    })
      .composite([
        { input: makeHeaderSvg(slide), top: 0, left: 0 },
        { input: framedShot, top: shotY, left: shotX },
        { input: bezel, top: shotY - 8, left: shotX - 8 },
      ])
      .flatten({ background: BG }) // App Store rejects alpha-channel PNGs
      .removeAlpha()
      .png({ compressionLevel: 9 })
      .toFile(outPath);

    outputs.push(outPath);
  }
  return outputs;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = await generateAll();
  for (const f of files) console.log(`OK ${f}`);
}
