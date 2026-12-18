// POST /api/strava/upload {id, tz}: upload one of the user's rides, read from the database (not from the browser).
import { json, StravaError, upload, userId } from '@/lib/server/strava';

export const maxDuration = 60;                  // Strava processes uploads in the background: wait up to ~50 s

export async function POST(req: Request) {
  const uid = await userId(req);
  if (!uid) return json({ ok: false, error: 'Sign in to use Strava' }, 401);
  const body = await req.json().catch(() => ({}));
  const id = String(body.id || '').replace(/[^0-9A-Za-z_-]/g, '').slice(0, 40);
  if (!id) return json({ ok: false, error: 'Missing ride id' }, 400);
  try { return json({ ok: true, ride: await upload(uid, id, typeof body.tz === 'string' ? body.tz : undefined) }); }
  catch (e) { return json({ ok: false, error: e instanceof StravaError ? e.message : 'Strava upload failed' }, 502); }
}
