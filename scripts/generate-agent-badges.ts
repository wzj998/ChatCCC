// Generate 128x128 agent badge PNGs from official app/brand source images.
// Usage: npx tsx scripts/generate-agent-badges.ts [badge...]

import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import sharp from "sharp";

const OUT_DIR = resolve(import.meta.dirname ?? __dirname, "..", "images", "avatars", "badges");
const SOURCE_DIR = resolve(import.meta.dirname ?? __dirname, "..", "images", "avatars", "brand-sources");
const SIZE = 128;
const ICON_SIZE = 112;

interface BadgeDef {
  name: string;
  source: string;
  rounded?: boolean;
  whitePlate?: boolean;
}

const BADGES: BadgeDef[] = [
  { name: "antigravity", source: "gemini_official.png", whitePlate: true },
  {
    name: "claude",
    source: "claude_code_app_icon.png",
  },
  {
    name: "cursor",
    source: "cursor_icon_512.png",
    rounded: true,
  },
  {
    name: "codex",
    source: "codex_app_icon.png",
  },
  {
    name: "dsh",
    // Official deepseek-ai GitHub organization avatar.
    source: "deepseek_official.png",
    rounded: true,
  },
];

async function main(): Promise<void> {
  mkdirSync(OUT_DIR, { recursive: true });
  const requestedBadges = new Set(process.argv.slice(2));
  const badges = requestedBadges.size > 0
    ? BADGES.filter((badge) => requestedBadges.has(badge.name))
    : BADGES;

  for (const def of badges) {
    if (def.whitePlate) {
      const icon = await sharp(resolve(SOURCE_DIR, def.source)).trim().resize(84, 84).png().toBuffer();
      const plate = Buffer.from('<svg width="128" height="128" xmlns="http://www.w3.org/2000/svg"><rect x="8" y="8" width="112" height="112" rx="26" fill="white" stroke="#e5e7eb" stroke-width="1.5"/></svg>');
      const outPath = resolve(OUT_DIR, `badge_${def.name}.png`);
      await sharp(plate).composite([{ input: icon, left: 22, top: 22 }]).png().toFile(outPath);
      console.log(`Wrote ${outPath}`);
      continue;
    }
    let iconPipeline = sharp(resolve(SOURCE_DIR, def.source))
      .ensureAlpha()
      .trim({ background: { r: 0, g: 0, b: 0, alpha: 0 }, threshold: 5 })
      .resize(ICON_SIZE, ICON_SIZE, {
        fit: "contain",
        kernel: sharp.kernel.lanczos3,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      })
      .sharpen({ sigma: 0.45, m1: 0.6, m2: 1.8 });

    if (def.rounded) {
      const radius = 24;
      const mask = Buffer.from(`
<svg width="${ICON_SIZE}" height="${ICON_SIZE}" viewBox="0 0 ${ICON_SIZE} ${ICON_SIZE}" xmlns="http://www.w3.org/2000/svg">
  <rect width="${ICON_SIZE}" height="${ICON_SIZE}" rx="${radius}" fill="white"/>
</svg>`);
      iconPipeline = iconPipeline.composite([{ input: mask, blend: "dest-in" }]);
    }

    const icon = await iconPipeline
      .png()
      .toBuffer();
    const png = await sharp({
      create: {
        width: SIZE,
        height: SIZE,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    })
      .composite([{ input: icon, left: Math.round((SIZE - ICON_SIZE) / 2), top: Math.round((SIZE - ICON_SIZE) / 2) }])
      .png()
      .toBuffer();
    const outPath = resolve(OUT_DIR, `badge_${def.name}.png`);
    writeFileSync(outPath, png);
    console.log(`Wrote ${outPath} (${png.length} bytes)`);
  }
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
