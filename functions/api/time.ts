import { buildCorsHeaders, handleCorsPreflight, type CorsEnvConfig } from '../../src/lib/serverCors';

interface EventContext {
  request: Request;
  env?: CorsEnvConfig;
}

export async function onRequestOptions(context: EventContext): Promise<Response> {
  return handleCorsPreflight(context.request, {
    env: context.env,
    allowedMethods: ['GET', 'OPTIONS'],
    allowedHeaders: ['Accept'],
    allowCredentials: false
  });
}

export async function onRequestGet(context?: EventContext): Promise<Response> {
  const serverTimeMs = Date.now();
  const headers = context?.request
    ? buildCorsHeaders(context.request, {
        env: context.env,
        allowedMethods: ['GET', 'OPTIONS'],
        allowCredentials: false
      }).headers
    : new Headers({
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff'
      });

  headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');

  return new Response(
    JSON.stringify({
      serverTimeMs,
      iso: new Date(serverTimeMs).toISOString()
    }),
    {
      status: 200,
      headers
    }
  );
}
