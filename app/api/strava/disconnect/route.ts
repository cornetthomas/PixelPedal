// POST /api/strava/disconnect: revoke PixelPedal's access at Strava and forget the tokens.
import { disconnect, json, status, userId } from '@/lib/server/strava';

export async function POST(req: Request) {
  const uid = await userId(req);
  if (!uid) return json({ ok: false, error: 'Sign in to use Strava' }, 401);
  try {
    await disconnect(uid);
    return json({ ok: true, strava: await status(uid) });
  } catch (e) { return json({ ok: false, error: (e as Error).message }, 502); }
}
