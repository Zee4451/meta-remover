/**
 * GhostMeta AI — Vercel Serverless Health Check
 * GET /api/health
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-api-key',
  'Cache-Control': 'no-store'
};

export async function GET() {
  return Response.json(
    { ok: true, service: 'ghostmeta-vercel' },
    { status: 200, headers: CORS_HEADERS }
  );
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}
