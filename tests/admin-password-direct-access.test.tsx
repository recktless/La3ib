import { describe, it, expect, beforeEach } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import App from '../src/App';
import { executeAdminAction } from '../src/lib/adminOperations';
import { onRequestPost as adminEdgePost } from '../functions/api/admin/[[path]]';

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

describe('Post-Removal Direct Access & Preserved Admin Authorization', () => {
  beforeEach(() => {
    (globalThis as any).localStorage = createStorageMock();
    (globalThis as any).sessionStorage = createStorageMock();
  });

  it('opens main app directly in guest mode with zero admin privilege leakage', () => {
    const html = renderToStaticMarkup(<App />);

    expect(html).not.toContain('Admin Bypass Password');
    expect(html).not.toContain('Administrator Access');
    expect(html).not.toContain('Admin Dashboard');
    expect(html).not.toContain('khalidalami5555@gmail.com');
  });

  it('rejects unauthenticated or forged bypass token attempts on privileged admin actions', async () => {
    const res = await executeAdminAction({
      action: 'ban-player',
      authHeader: 'Bearer fake.bypass.token',
      body: { targetUserId: 'player-123', isPermanent: true },
      projectId: 'influential-odyssey-hggh3',
      databaseId: 'ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d'
    });

    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  it('rejects missing Bearer authentication in Cloudflare Pages /api/admin/[[path]] edge handler', async () => {
    const req = new Request('https://la3ibkw.com/api/admin/ban-player', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'la3ib_admin_session=legacy-cookie-token'
      },
      body: JSON.stringify({ targetUserId: 'player-123', isPermanent: true })
    });

    const edgeRes = await adminEdgePost({
      request: req,
      env: {
        FIREBASE_PROJECT_ID: 'influential-odyssey-hggh3',
        FIRESTORE_DATABASE_ID: 'ai-studio-la3ib-c2efd6fd-7a67-4343-b3f5-86cd82af971d'
      },
      functionPath: '/api/admin/ban-player',
      waitUntil: () => {},
      next: async () => new Response(),
      params: { path: ['ban-player'] },
      data: {}
    });

    expect(edgeRes.status).toBe(401);
    const data: any = await edgeRes.json();
    expect(data.success).toBe(false);
  });
});
