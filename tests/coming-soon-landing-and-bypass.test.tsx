import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import App from '../src/App';

function createStorageMock() {
  let store: Record<string, string> = {};
  return {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, val: string) => {
      store[key] = String(val);
    },
    removeItem: (key: string) => {
      delete store[key];
    },
    clear: () => {
      store = {};
    },
    get length() {
      return Object.keys(store).length;
    },
    key: (idx: number) => Object.keys(store)[idx] ?? null
  };
}

describe('Coming Soon Complete Removal Verification', () => {
  beforeEach(() => {
    (globalThis as any).localStorage = createStorageMock();
    (globalThis as any).sessionStorage = createStorageMock();
  });

  it('removes all Coming Soon UI components, launchMode gate, and edge bypass handlers', () => {
    const root = process.cwd();
    const removedPaths = [
      'src/config/launchMode.ts',
      'src/components/coming-soon/ComingSoonPage.tsx',
      'src/components/coming-soon/AdminBypassModal.tsx',
      'src/components/coming-soon/AdminBypassBanner.tsx',
      'src/components/coming-soon/BrandWavesBackground.tsx',
      'src/components/coming-soon/ComingSoonHeadline.tsx',
      'src/components/coming-soon/FloatingSportsScene.tsx',
      'src/components/coming-soon/OfficialStickersScene.tsx',
      'src/components/coming-soon/SportsEquipment.tsx',
      'functions/api/admin/verify-coming-soon-bypass.ts',
      'functions/api/admin/check-coming-soon-bypass.ts',
      'functions/api/admin/logout.ts'
    ];

    for (const relPath of removedPaths) {
      expect(fs.existsSync(path.join(root, relPath)), `Expected ${relPath} to be removed`).toBe(false);
    }
  });

  it('removes Coming Soon titles, preloads, and bypass routes from index.html, App.tsx, and server.ts', () => {
    const root = process.cwd();
    const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    const appTsx = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
    const serverTs = fs.readFileSync(path.join(root, 'server.ts'), 'utf8');

    expect(indexHtml).toContain('<title>La3ib | لاعب</title>');
    expect(indexHtml).not.toContain('Coming Soon');
    expect(indexHtml).not.toContain('coming_soon.webp');
    expect(indexHtml).not.toContain('Coming_Soon_Sports_Celebration');

    expect(appTsx).not.toContain('COMING_SOON_MODE');
    expect(appTsx).not.toContain('ComingSoonPage');
    expect(appTsx).not.toContain('AdminBypassBanner');
    expect(appTsx).not.toContain('launchMode');

    expect(serverTs).not.toContain('verify-coming-soon-bypass');
    expect(serverTs).not.toContain('check-coming-soon-bypass');
    expect(serverTs).not.toContain('la3ib_admin_session');
    expect(serverTs).not.toContain('ADMIN_BYPASS_SECRET');
  });

  it('mounts the real La3ib AppProvider/AppContent directly for new visitors without any Coming Soon screen', () => {
    const html = renderToStaticMarkup(<App />);

    expect(html).not.toContain('COMING SOON!');
    expect(html).not.toContain('Coming Soon!');
    expect(html).not.toContain('Staff Pre-Launch Preview');
    expect(html).not.toContain('Admin Bypass Password');
    expect(html).toContain('Loading La3ib');
    expect(html).toContain('Playful_LA3IB_Arabic-English_Logo');
  });
});
