import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const pub = path.join(process.cwd(), 'src/client/public');

// Icons are generated at build time (never committed as binaries).
beforeAll(() => {
  execFileSync('node', ['scripts/generate-icons.mjs'], { stdio: 'pipe' });
});

describe('PWA offline scorecard', () => {
  it('manifest is installable (name, standalone, 192/512/maskable icons)', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(pub, 'manifest.webmanifest'), 'utf8'));
    expect(manifest.name).toBe('Krikbuzz Live');
    expect(manifest.display).toBe('standalone');
    expect(manifest.start_url).toBe('/');
    expect(manifest.theme_color).toBeTruthy();
    expect(manifest.background_color).toBeTruthy();
    const sizes = manifest.icons.map((i: any) => `${i.sizes}:${i.purpose}`);
    expect(sizes).toContain('192x192:any');
    expect(sizes).toContain('512x512:any');
    expect(sizes).toContain('512x512:maskable');
    for (const icon of manifest.icons) {
      const file = path.join(pub, icon.src);
      expect(fs.existsSync(file), icon.src).toBe(true);
      const png = fs.readFileSync(file);
      // PNG magic bytes + IHDR dimensions match the declared sizes
      expect(png.subarray(0, 4).toString('hex')).toBe('89504e47');
      const [w, h] = icon.sizes.split('x').map(Number);
      expect(png.readUInt32BE(16)).toBe(w);
      expect(png.readUInt32BE(20)).toBe(h);
    }
    // apple-touch-icon (180) is generated too
    const apple = fs.readFileSync(path.join(pub, 'icons/apple-touch-icon.png'));
    expect(apple.readUInt32BE(16)).toBe(180);
  });

  it('service worker caches shell + snapshot, never POSTs or other API', () => {
    const sw = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8');
    expect(sw).toContain("request.method !== 'GET'");
    expect(sw).toContain("url.pathname === '/api/matches'");
    expect(sw).toContain('x-kb-cached-at');
    expect(sw).toContain('/manifest.webmanifest');
    expect(sw).not.toContain('/api/auth');
  });

  it('client registers the SW in production and links the manifest', () => {
    const main = fs.readFileSync(path.join(process.cwd(), 'src/client/main.tsx'), 'utf8');
    expect(main).toContain('import.meta.env.PROD');
    expect(main).toContain("serviceWorker.register('/sw.js')");
    const html = fs.readFileSync(path.join(process.cwd(), 'src/client/index.html'), 'utf8');
    expect(html).toContain('rel="manifest"');
    expect(html).toContain('/manifest.webmanifest');
  });
});
