// POST /api/strava/auto {auto}: upload rides automatically when they end.
import { json, setAuto, status, userId } from '@/lib/server/strava';

export async function POST(req: Request) {
  const uid = await userId(req);
  if (!uid) return json({ ok: false, error: 'Sign in to use Strava' }, 401);
  try {
    const { auto } = await req.json().catch(() => ({}));
    await setAuto(uid, !!auto);
    return json({ ok: true, strava: await status(uid) });
  } catch (e) { return json({ ok: false, error: (e as Error).message }, 502); }
}
