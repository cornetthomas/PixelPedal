// GET /api/strava: is Strava available, and is this user connected?
import { json, status, stravaConfigured, userId } from '@/lib/server/strava';

export async function GET(req: Request) {
  if (!stravaConfigured()) return json({ ok: true, configured: false, connected: false, auto: false, athlete: null });
  const uid = await userId(req);
  if (!uid) return json({ ok: false, error: 'Sign in to use Strava' }, 401);
  try { return json(await status(uid)); }
  catch (e) { return json({ ok: false, error: (e as Error).message }, 502); }
}
