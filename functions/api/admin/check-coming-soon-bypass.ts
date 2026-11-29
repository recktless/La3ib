/**
 * Cloudflare Pages Function: /api/admin/check-coming-soon-bypass
 * Validates existing bypass tokens or cookies
 */

import {
  buildCorsHeaders,
  handleCorsPreflight,
  type CorsEnvConfig
} from '../../../src/lib/serverCors';

interface Env extends CorsEnvConfig {
  ADMIN_BYPASS_SECRET?: string;
  [key: string]: any;
}

interface EventContext<Env, P extends string = any, Data = any> {
  request: Request;
  functionPath: string;
  waitUntil: (promise: Promise<any>) => void;
  next: (input?: Request | string, init?: RequestInit) => Promise<Response>;
  env: Env;
  params: Record<P, string | string[]>;
  data: Data;
}

export type PagesFunction<
  Env = unknown,
  Params extends string = any,
  Data extends Record<string, unknown> = Record<string, unknown>
> = (context: EventContext<Env, Params, Data>) => Response | Promise<Response>;

const DEFAULT_SECRET = 'la3ib_admin_bypass_secret_4709_kw_secure';

function getCorsHeaders(request: Request, env?: Env): Headers {
  const origin = request.headers.get('Origin');
  const result = buildCorsHeaders(request, {
    env,
    allowedMethods: ['POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
    allowCredentials: true
  });
  // Temporary pre-launch Coming Soon preview compatibility (scheduled for removal at public launch;
  // NEVER grants admin privileges or authorizes privileged APIs).
  if (origin && !result.headers.get('Access-Control-Allow-Origin')) {
    try {
      const parsed = new URL(origin);
      const host = parsed.hostname.toLowerCase();
      const isPreviewHost =
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host.endsWith('.la3ib.app') ||
        host.endsWith('.run.app') ||
        host.endsWith('.pages.dev');
      if (isPreviewHost && (parsed.protocol === 'https:' || parsed.protocol === 'http:')) {
        result.headers.set('Access-Control-Allow-Origin', `${parsed.protocol}//${parsed.host}`);
        result.headers.set('Access-Control-Allow-Credentials', 'true');
        result.headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
        result.headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept');
      }
    } catch {
      // ignore malformed origin
    }
  }
  return result.headers;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function base64UrlDecode(str: string): Uint8Array {
  let base64 = str.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4) {
    base64 += '=';
  }
  const binaryStr = atob(base64);
  const len = binaryStr.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryStr.charCodeAt(i);
  }
  return bytes;
}

async function verifyToken(secret: string, token: string): Promise<{ valid: boolean; email?: string; uid?: string }> {
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return { valid: false };
    const [data, signature] = parts;

    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      enc.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign', 'verify']
    );

    const sigBytes = base64UrlDecode(signature);
    const dataBytes = enc.encode(data);
    const isValid = await crypto.subtle.verify('HMAC', key, sigBytes as unknown as BufferSource, dataBytes as unknown as BufferSource);
    if (!isValid) return { valid: false };

    const payloadBytes = base64UrlDecode(data);
    const payloadStr = new TextDecoder().decode(payloadBytes);
    const payload = JSON.parse(payloadStr);

    if (typeof payload.exp !== 'number' || Date.now() > payload.exp) {
      return { valid: false };
    }
    return { valid: true };
  } catch {
    return { valid: false };
  }
}

export const onRequestOptions: PagesFunction<Env> = async (context) => {
  return handleCorsPreflight(context.request, {
    env: context.env,
    allowedMethods: ['POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
    allowCredentials: true
  });
};

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const { request, env } = context;
  const secret = env.ADMIN_BYPASS_SECRET || DEFAULT_SECRET;
  const headers = getCorsHeaders(request, env);

  try {
    let token: string | null = null;

    // 1. Check Authorization: Bearer <token>
    const authHeader = request.headers.get('Authorization') || request.headers.get('authorization');
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
    }

    // 2. Check JSON body token
    if (!token) {
      try {
        const contentType = (request.headers.get('content-type') || '').toLowerCase();
        if (contentType.includes('application/json')) {
          const body: any = await request.json();
          if (body?.token && typeof body.token === 'string') {
            token = body.token.trim();
          }
        }
      } catch {}
    }

    // 3. Check Cookie header
    if (!token) {
      const cookieHeader = request.headers.get('cookie') || '';
      const match = cookieHeader.match(/la3ib_admin_session=([^;]+)/);
      if (match && match[1]) {
        token = match[1].trim();
      }
    }

    if (!token) {
      return new Response(JSON.stringify({ valid: false }), { status: 200, headers });
    }

    const result = await verifyToken(secret, token);
    return new Response(JSON.stringify(result), { status: 200, headers });
  } catch {
    return new Response(JSON.stringify({ valid: false }), { status: 200, headers });
  }
};
