// GET /api/strava/callback: Strava sends the rider back here after Connect. Back to the app with ?strava=<result>.
import { checkState, connect, StravaError } from '@/lib/server/strava';

export async function GET(req: Request) {
  const url = new URL(req.url), q = url.searchParams;
  const back = (result: string, msg = '') =>
    Response.redirect(`${url.origin}/?${new URLSearchParams(msg ? { strava: result, msg } : { strava: result })}`, 303);
  const uid = checkState(q.get('state') || '');
  if (!uid) return back('error', 'This Strava link has expired. Press Connect again.');
  if (q.get('error') || !q.get('code')) return back('cancelled');
  if (!(q.get('scope') || '').includes('activity:write'))
    return back('error', 'PixelPedal needs permission to upload activities. Press Connect again and keep “Upload your activities” ticked.');
  try {
    const name = await connect(uid, q.get('code')!);
    return back('connected', name);
  } catch (e) {
    return back('error', e instanceof StravaError ? e.message : 'Strava was not connected');
  }
}
