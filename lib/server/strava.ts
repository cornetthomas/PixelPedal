// Strava sync, server side only (used by app/api/strava/*). Never import this from browser code.
// One PixelPedal Strava app: STRAVA_CLIENT_ID / STRAVA_CLIENT_SECRET. Tokens are kept per user in
// public.strava_connections, which only the service role key can reach.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const STRAVA_API = 'https://www.strava.com/api/v3';
const env = (k: string) => process.env[k] || '';

export class StravaError extends Error {}

export const stravaConfigured = () =>
  !!(env('STRAVA_CLIENT_ID') && env('STRAVA_CLIENT_SECRET') && env('NEXT_PUBLIC_SUPABASE_URL') && env('SUPABASE_SERVICE_ROLE_KEY'));

let admin: SupabaseClient | null = null;
export function db() {
  admin ??= createClient(env('NEXT_PUBLIC_SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'),
    { auth: { persistSession: false, autoRefreshToken: false } });
  return admin;
}

/** The signed-in PixelPedal user, from the request's `Authorization: Bearer <Supabase access token>`. */
export async function userId(req: Request): Promise<string | null> {
  const token = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
  if (!token || !stravaConfigured()) return null;
  const { data, error } = await db().auth.getUser(token);
  return error ? null : data.user?.id ?? null;
}

export const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

type Conn = { user_id: string; athlete_id: number | null; athlete_name: string | null; access_token: string;
  refresh_token: string; expires_at: number; auto_upload: boolean };

async function conn(uid: string): Promise<Conn | null> {
  const { data, error } = await db().from('strava_connections').select('*').eq('user_id', uid).maybeSingle();
  if (error) throw new StravaError('Could not read your Strava connection');
  return data as Conn | null;
}

/** What the browser may know: never the tokens. */
export async function status(uid: string) {
  const c = await conn(uid);
  return { ok: true, configured: true, connected: !!c, auto: !!c?.auto_upload,
    athlete: c ? { id: c.athlete_id, name: c.athlete_name } : null };
}

/** Call Strava; return parsed JSON or throw StravaError with Strava's message. */
async function call(method: string, url: string, opts: { form?: Record<string, string>; body?: BodyInit; headers?: Record<string, string> } = {}) {
  const headers = { ...opts.headers };
  let body = opts.body;
  if (opts.form) { body = new URLSearchParams(opts.form); headers['Content-Type'] = 'application/x-www-form-urlencoded'; }
  let res: Response;
  try { res = await fetch(url, { method, body, headers, signal: AbortSignal.timeout(30000) }); }
  catch (e) { throw new StravaError(`Could not reach Strava: ${e instanceof Error ? e.message : e}`); }
  const out = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errs = (out.errors || []).map((x: { field?: string; code?: string }) => `${x.field || ''} ${x.code || ''}`.trim()).join('; ');
    throw new StravaError(`Strava said ${res.status}: ${(out.message || res.statusText) + (errs ? ` (${errs})` : '')}`);
  }
  return out;
}

type Tokens = { access_token: string; refresh_token: string; expires_at: number; athlete?: { id: number; firstname?: string; lastname?: string } };

async function saveTokens(uid: string, tok: Tokens, extra: Partial<Conn> = {}) {
  const row: Partial<Conn> & { updated_at: string } = {
    user_id: uid, access_token: tok.access_token, refresh_token: tok.refresh_token, expires_at: tok.expires_at,
    updated_at: new Date().toISOString(), ...extra,
  };
  if (tok.athlete) {
    row.athlete_id = tok.athlete.id;
    row.athlete_name = `${tok.athlete.firstname || ''} ${tok.athlete.lastname || ''}`.trim();
  }
  const { error } = await db().from('strava_connections').upsert(row);
  if (error) throw new StravaError('Could not save your Strava connection');
}

/** A valid access token, refreshed when it is about to expire (they last 6 hours). */
async function accessToken(uid: string) {
  const c = await conn(uid);
  if (!c) throw new StravaError('Not connected to Strava');
  if (c.expires_at - 120 > Date.now() / 1000) return c.access_token;
  const tok: Tokens = await call('POST', 'https://www.strava.com/oauth/token', { form: {
    client_id: env('STRAVA_CLIENT_ID'), client_secret: env('STRAVA_CLIENT_SECRET'),
    grant_type: 'refresh_token', refresh_token: c.refresh_token } });
  await saveTokens(uid, tok);
  return tok.access_token;
}

// --- OAuth: a signed `state` ties Strava's callback to the user who pressed Connect ---------------
const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64url');
const sign = (data: string) => createHmac('sha256', 'pixelpedal-strava-state:' + env('STRAVA_CLIENT_SECRET')).update(data).digest('base64url');

export function authorizeUrl(uid: string, origin: string) {
  const data = b64(JSON.stringify({ u: uid, exp: Date.now() + 10 * 60 * 1000 }));
  return 'https://www.strava.com/oauth/authorize?' + new URLSearchParams({
    client_id: env('STRAVA_CLIENT_ID'), redirect_uri: origin + '/api/strava/callback', response_type: 'code',
    approval_prompt: 'auto', scope: 'activity:write', state: data + '.' + sign(data),
  });
}

/** The user id in a state we signed, or null if it is forged or older than 10 minutes. */
export function checkState(state: string): string | null {
  const [data, mac] = state.split('.');
  if (!data || !mac) return null;
  const want = Buffer.from(sign(data)), got = Buffer.from(mac);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const { u, exp } = JSON.parse(Buffer.from(data, 'base64url').toString());
    return typeof u === 'string' && exp > Date.now() ? u : null;
  } catch { return null; }
}

export async function connect(uid: string, code: string) {
  const tok: Tokens = await call('POST', 'https://www.strava.com/oauth/token', { form: {
    client_id: env('STRAVA_CLIENT_ID'), client_secret: env('STRAVA_CLIENT_SECRET'), code, grant_type: 'authorization_code' } });
  await saveTokens(uid, tok);
  return `${tok.athlete?.firstname || ''} ${tok.athlete?.lastname || ''}`.trim();
}

export async function setAuto(uid: string, auto: boolean) {
  const { error } = await db().from('strava_connections').update({ auto_upload: auto, updated_at: new Date().toISOString() }).eq('user_id', uid);
  if (error) throw new StravaError('Could not save the setting');
}

export async function disconnect(uid: string) {
  const c = await conn(uid);
  if (c) await call('POST', 'https://www.strava.com/oauth/deauthorize', { form: { access_token: c.access_token } }).catch(() => {});
  const { error } = await db().from('strava_connections').delete().eq('user_id', uid);   // forget the tokens anyway
  if (error) throw new StravaError('Could not remove your Strava connection');
}

// --- Upload: the ride as a TCX file ---------------------------------------------------------------
type Sample = { t?: number; p?: number; cad?: number | null; hr?: number | null; kmh?: number; km?: number; grade?: number };
type Ride = { id: string; start: string; movingTimeS?: number; distanceKm?: number; workKJ?: number; avgHr?: number | null;
  maxHr?: number | null; demo?: boolean; plan?: { name: string; completed?: boolean; stepsDone?: number; steps?: number } | null;
  strava?: { activityId?: number; duplicate?: boolean; at?: string } };

const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');

/** A TCX file (Garmin XML) with one trackpoint per second: time, distance, altitude, HR, cadence, power, speed. */
export function rideTcx(ride: Ride, samples: Sample[]) {
  const start = new Date(Math.floor(new Date(ride.start).getTime() / 1000) * 1000);
  let alt = 100, prevKm = 0;
  const pts = samples.map(s => {
    const km = +(s.km || 0);
    alt = Math.max(0, alt + (+(s.grade || 0)) / 100 * (km - prevKm) * 1000);
    prevKm = km;
    const x = [`<Time>${iso(new Date(start.getTime() + Math.trunc(s.t || 0) * 1000))}</Time>`,
      `<AltitudeMeters>${alt.toFixed(1)}</AltitudeMeters>`, `<DistanceMeters>${(km * 1000).toFixed(1)}</DistanceMeters>`];
    if (s.hr) x.push(`<HeartRateBpm><Value>${Math.trunc(s.hr)}</Value></HeartRateBpm>`);
    if (s.cad != null) x.push(`<Cadence>${Math.trunc(s.cad)}</Cadence>`);
    x.push(`<Extensions><ns3:TPX><ns3:Speed>${((s.kmh || 0) / 3.6).toFixed(2)}</ns3:Speed><ns3:Watts>${Math.trunc(s.p || 0)}</ns3:Watts></ns3:TPX></Extensions>`);
    return '<Trackpoint>' + x.join('') + '</Trackpoint>';
  });
  const hr = ride.avgHr && ride.maxHr
    ? `<AverageHeartRateBpm><Value>${ride.avgHr}</Value></AverageHeartRateBpm><MaximumHeartRateBpm><Value>${ride.maxHr}</Value></MaximumHeartRateBpm>` : '';
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2" xmlns:ns3="http://www.garmin.com/xmlschemas/ActivityExtension/v2">'
    + `<Activities><Activity Sport="Biking"><Id>${iso(start)}</Id><Lap StartTime="${iso(start)}">`
    + `<TotalTimeSeconds>${Math.trunc(ride.movingTimeS || samples.length)}</TotalTimeSeconds>`
    + `<DistanceMeters>${((ride.distanceKm || 0) * 1000).toFixed(1)}</DistanceMeters>`
    + `<Calories>${Math.trunc(ride.workKJ || 0)}</Calories>${hr}`
    + '<Intensity>Active</Intensity><TriggerMethod>Manual</TriggerMethod>'
    + `<Track>${pts.join('')}</Track></Lap></Activity></Activities></TrainingCenterDatabase>`;
}

/** "Morning ride in PixelPedal", by the hour where the rider is (`tz`, from their browser). */
export function rideTitle(ride: Ride, tz?: string) {
  if (ride.plan) return `PixelPedal · ${ride.plan.name}`;
  let h: number;
  try { h = +new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: tz || 'UTC' }).format(new Date(ride.start)); }
  catch { h = new Date(ride.start).getUTCHours(); }
  const part = h >= 5 && h < 12 ? 'Morning' : h >= 12 && h < 17 ? 'Afternoon' : h >= 17 && h < 22 ? 'Evening' : 'Night';
  return `${part} ride in PixelPedal`;
}

export function rideDescription(ride: Ride) {
  const lines: string[] = [];
  const p = ride.plan;
  if (p) lines.push(`Plan ${p.name}: ${p.completed ? 'completed' : `${p.stepsDone}/${p.steps} steps`}`);
  lines.push('Ridden in PixelPedal.');
  return lines.join('\n');
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Upload one of the user's rides from the database; return the ride with its `strava` record. */
export async function upload(uid: string, rid: string, tz?: string): Promise<Ride> {
  const [r, s] = await Promise.all([
    db().from('rides').select('summary').eq('user_id', uid).eq('id', rid).maybeSingle(),
    db().from('ride_samples').select('samples').eq('user_id', uid).eq('ride_id', rid).maybeSingle(),
  ]);
  if (r.error || !r.data) throw new StravaError('Ride not found in your account');
  const ride: Ride = { ...r.data.summary, id: rid }, samples: Sample[] = s.data?.samples || [];
  if (ride.demo) throw new StravaError('Demo rides use fake data and are not uploaded');
  if (samples.length < 2) throw new StravaError('This ride has no per-second data to upload');
  if (ride.strava?.activityId) return ride;

  const auth = { Authorization: `Bearer ${await accessToken(uid)}` };
  const form = new FormData();
  for (const [k, v] of Object.entries({ data_type: 'tcx', trainer: '1', external_id: `pixelpedal-${rid}`,
    name: rideTitle(ride, tz), description: rideDescription(ride) })) form.append(k, v);
  form.append('file', new Blob([rideTcx(ride, samples)], { type: 'application/xml' }), rid + '.tcx');
  let up = await call('POST', STRAVA_API + '/uploads', { body: form, headers: auth });

  let result: { activityId: number; duplicate?: boolean; at?: string } | null = null;
  for (let i = 0; i < 25; i++) {                                     // Strava processes uploads in the background
    if (up.activity_id) { result = { activityId: up.activity_id }; break; }
    if (up.error) {
      const dup = /duplicate of .*?(\d{5,})/.exec(up.error);
      if (!dup) throw new StravaError('Strava rejected the ride: ' + String(up.error).replace(/<[^>]+>/g, ''));
      result = { activityId: +dup[1], duplicate: true };
      break;
    }
    await sleep(2000);
    up = await call('GET', `${STRAVA_API}/uploads/${up.id}`, { headers: auth });
  }
  if (!result) throw new StravaError('Strava is still processing the upload: check your Strava feed in a minute');

  if (!result.duplicate) {                                           // show it as a virtual ride, like other indoor apps
    await call('PUT', `${STRAVA_API}/activities/${result.activityId}`, {
      body: JSON.stringify({ sport_type: 'VirtualRide', trainer: true }), headers: { ...auth, 'Content-Type': 'application/json' },
    }).catch(() => {});
  }
  result.at = iso(new Date());
  ride.strava = result;
  const { error } = await db().from('rides').update({ summary: ride }).eq('user_id', uid).eq('id', rid);
  if (error) throw new StravaError('Uploaded to Strava, but could not save the link to your ride');
  return ride;
}
