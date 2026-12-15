// Resizes the About page photos to web sizes: node scripts/make-about-photos.mjs <folder with about1..about5 originals>
// Writes public/about/about-N-480.webp and about-N-800.webp (EXIF rotation applied, metadata stripped).
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const src = process.argv[2];
if (!src) throw new Error('Usage: node scripts/make-about-photos.mjs <folder>');
const out = fileURLToPath(new URL('../public/about/', import.meta.url));
mkdirSync(out, { recursive: true });
for (let n = 1; n <= 5; n++) {
  for (const w of [480, 800]) {
    const info = await sharp(join(src, `about${n}`))
      .rotate()
      .resize({ width: w, withoutEnlargement: true })
      .webp({ quality: 78 })
      .toFile(join(out, `about-${n}-${w}.webp`));
    console.log(`about-${n}-${w}.webp ${info.width}x${info.height} ${Math.round(info.size / 1024)} KB`);
  }
}
