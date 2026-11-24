export async function onRequestGet(): Promise<Response> {
  const serverTimeMs = Date.now();
  return new Response(
    JSON.stringify({
      serverTimeMs,
      iso: new Date(serverTimeMs).toISOString(),
    }),
    {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      },
    }
  );
}
