// POST /api/strava/connect: the Strava page to send this user to. The browser then goes there itself,
// because a page navigation can't carry the Authorization header.
import { authorizeUrl, json, userId } from '@/lib/server/strava';

export async function POST(req: Request) {
  const uid = await userId(req);
  if (!uid) return json({ ok: false, error: 'Sign in to use Strava' }, 401);
  return json({ ok: true, url: authorizeUrl(uid, new URL(req.url).origin) });
}
