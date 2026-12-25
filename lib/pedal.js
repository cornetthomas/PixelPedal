// PixelPedal app: the canvas world, Bluetooth trainer control, rides and plans.
// Moved from the original index.html; app/page.tsx renders the markup and calls start() once.
import { createClient } from '@supabase/supabase-js';
import { parsePlan, PLAN_RE } from './plans';
import * as idb from './idb';

let started = false;
export function start() {
if (started) return;   // React runs effects twice in development
started = true;

const $ = id => document.getElementById(id);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const sm = t => t * t * (3 - 2 * t);
const lerp = (a, b, t) => a + (b - a) * t;

// ---------- state ----------
const S = {
  power: 0, cadence: 0, speed: 0, hr: 0, lastData: 0, lastHR: 0,
  mode: 'erg',         // what the trainer is doing right now: erg | sim | route
  erg: true,           // the ERG switch
  offMode: 'route',    // what to do with ERG off: sim (fixed slope) | route (follow the road)
  target: +localStorage.pedalTarget || 150,
  grade: 0,
  ftp: +localStorage.pedalFtp || 200,
  ride: null,          // { id, start, worldStartKm } while a ride is on
  paused: false,
};
const freshR = () => ({ elapsed: 0, distance: 0, ascent: 0, sumP: 0, n: 0, max: 0, sumHR: 0, nHR: 0, maxHR: 0, sumCad: 0,
  roll: [], np4: 0, npN: 0, chart: [], all: [] });
const R = freshR();
const p3 = [];

// ---------- zones ----------
const ZONES = [
  [0.55, 'Z1 · Recovery', '#c9c0ae'],
  [0.76, 'Z2 · Endurance', '#7f9bd6'],
  [0.91, 'Z3 · Tempo', '#9fb58f'],
  [1.06, 'Z4 · Threshold', '#e3c26a'],
  [1.21, 'Z5 · VO2 max', '#e59a6b'],
  [Infinity, 'Z6 · Anaerobic', '#d46a6a'],
];
const zoneOf = p => ZONES.find(z => p < z[0] * S.ftp);

// ---------- bluetooth: FTMS ----------
const FTMS = 0x1826, BIKE_DATA = 0x2ad2, CONTROL = 0x2ad9, HRS = 0x180d, HRM = 0x2a37;
let trainer = null, control = null, pending = null, cpChain = Promise.resolve(), reconnectTries = 0;

async function connectTrainer() {
  if (!navigator.bluetooth) return toast('Web Bluetooth needs Chrome or Edge, opened on http://localhost');
  if (trainer?.gatt.connected) { trainer.gatt.disconnect(); return; }
  try {
    trainer = await navigator.bluetooth.requestDevice({ filters: [{ services: [FTMS] }] });
    trainer.addEventListener('gattserverdisconnected', onTrainerLost);
    await setupTrainer();
  } catch (e) { if (e.name !== 'NotFoundError') toast(e.message); }
}

async function setupTrainer() {
  setLabel('Trainer', 'Connecting…', false);
  const server = await trainer.gatt.connect();
  const svc = await server.getPrimaryService(FTMS);
  const data = await svc.getCharacteristic(BIKE_DATA);
  data.addEventListener('characteristicvaluechanged', e => parseBikeData(e.target.value));
  await data.startNotifications();
  control = await svc.getCharacteristic(CONTROL);
  control.addEventListener('characteristicvaluechanged', e => onControlResponse(e.target.value));
  await control.startNotifications();
  await cp([0x00]);        // request control
  await cp([0x07]);        // start / resume
  reconnectTries = 0;
  setLabel('Trainer', trainer.name || 'Trainer', true);
  sendNow();
  keepAwake();
}

function onTrainerLost() {
  control = null;
  setLabel('Trainer', 'Reconnecting…', false);
  if (reconnectTries++ < 10) setTimeout(() => setupTrainer().catch(onTrainerLost), 3000);
  else setLabel('Trainer', 'Connect trainer', false);
}

// Control point writes are serialized; each waits for its indication (0x80, opcode, result).
function cp(bytes) {
  const run = () => new Promise(resolve => {
    if (!control) return resolve(false);
    const timer = setTimeout(() => { pending = null; resolve(false); }, 3000);
    pending = { op: bytes[0], done: ok => { clearTimeout(timer); pending = null; resolve(ok); } };
    control.writeValueWithResponse(new Uint8Array(bytes)).catch(() => pending?.done(false));
  });
  return (cpChain = cpChain.then(run, run));
}
function onControlResponse(v) {
  if (v.getUint8(0) === 0x80 && pending && v.getUint8(1) === pending.op) pending.done(v.getUint8(2) === 0x01);
}

async function sendNow() {
  if (!control) return;
  const msg = () => {
    if (S.mode === 'erg') {
      const w = Math.round(ergWatts());
      return [0x05, w & 0xff, (w >> 8) & 0xff];
    }
    const g = Math.round(S.grade * 100);                    // 0.01 %
    return [0x11, 0, 0, g & 0xff, (g >> 8) & 0xff, 40, 51]; // wind 0, grade, Crr 0.004, CwA 0.51
  };
  const ok = await cp(msg());
  if (!ok) { await cp([0x00]); await cp(msg()); }           // regain control once and retry
}
let sendTimer;
const scheduleSend = () => { clearTimeout(sendTimer); sendTimer = setTimeout(sendNow, 250); };

function parseBikeData(v) {
  const f = v.getUint16(0, true); let i = 2;
  if (!(f & 0x01)) { S.speed = v.getUint16(i, true) / 100; i += 2; }
  if (f & 0x02) i += 2;
  if (f & 0x04) { S.cadence = v.getUint16(i, true) / 2; i += 2; }
  if (f & 0x08) i += 2;
  if (f & 0x10) i += 3;
  if (f & 0x20) i += 2;
  if (f & 0x40) { S.power = Math.max(0, v.getInt16(i, true)); i += 2; }
  if (f & 0x80) i += 2;
  if (f & 0x100) i += 5;
  if (f & 0x200) { const hr = v.getUint8(i); i += 1; if (hr && Date.now() - S.lastHR > 3000) S.hr = hr; }
  S.lastData = Date.now();
}

// ---------- bluetooth: heart rate ----------
let hrDev = null;
async function connectHR() {
  if (!navigator.bluetooth) return toast('Web Bluetooth needs Chrome or Edge, opened on http://localhost');
  if (hrDev?.gatt.connected) { hrDev.gatt.disconnect(); return; }
  try {
    hrDev = await navigator.bluetooth.requestDevice({ filters: [{ services: [HRS] }] });
    hrDev.addEventListener('gattserverdisconnected', () => setLabel('HR', 'Heart rate', false));
    const ch = await (await (await hrDev.gatt.connect()).getPrimaryService(HRS)).getCharacteristic(HRM);
    ch.addEventListener('characteristicvaluechanged', e => {
      const v = e.target.value;
      S.hr = (v.getUint8(0) & 1) ? v.getUint16(1, true) : v.getUint8(1);
      S.lastHR = Date.now();
    });
    await ch.startNotifications();
    setLabel('HR', hrDev.name || 'Heart rate', true);
  } catch (e) { if (e.name !== 'NotFoundError') toast(e.message); }
}

// ---------- demo ----------
let demo = null;
function toggleDemo() {
  if (demo) { clearInterval(demo); demo = null; $('btnDemo').textContent = 'Demo'; return; }
  $('btnDemo').textContent = 'Stop demo';
  if (!S.ride) toast('Demo data on — press Start ride to roll');
  let p = 100, hr = 110;
  demo = setInterval(() => {
    const goal = woActive() && W.target != null ? W.target : S.mode === 'erg' ? ergWatts() : 190 + S.grade * 22;
    p += (goal - p) * 0.15 + (Math.random() - 0.5) * 18;
    hr += ((100 + p / S.ftp * 70) - hr) * 0.02;
    S.power = Math.max(0, Math.round(p));
    S.cadence = 85 + Math.round(Math.random() * 6);
    S.speed = clamp(8 + Math.cbrt(Math.max(p, 1)) * 4.2 - S.grade * 2.2, 6, 60);
    S.hr = Math.round(hr); S.lastHR = S.lastData = Date.now();
  }, 250);
}

// =====================================================================
//  TRAINING PLANS — FIT, ZWO, ERG/MRC files, parsed in the browser by lib/plans.ts
// =====================================================================
const W = { plans: [], preview: null, plan: null, idx: 0, stepT: 0, stepD: 0, elapsed: 0, done: false, intensity: 1, target: null };
const woActive = () => !!(W.plan && S.ride && !W.done);
const woStep = () => W.plan?.steps[W.idx];
const ergWatts = () => woActive() && W.target != null ? W.target : S.target;
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const stepFrac = st => st.dur === 'time' ? clamp(W.stepT / st.value, 0, 1) : st.dur === 'distance' ? clamp(W.stepD / st.value, 0, 1) : 0;
function stepWatts(st, frac = 0) {
  if (!st || st.free) return null;
  const v = st.lo + (st.hi - st.lo) * frac;
  return Math.round((st.unit === 'w' ? v : v * S.ftp) * W.intensity);
}
const visDur = st => st.dur === 'time' ? st.value : st.dur === 'distance' ? st.value / (30 / 3.6) : 60;
const planTotal = p => p.steps.reduce((a, st) => a + visDur(st), 0);

// which mode the trainer should be in: ERG unless it is switched off or the plan step has no power target
function syncMode() {
  const m = S.erg && !(woActive() && W.target == null) ? 'erg' : S.offMode;
  if (m === S.mode) return false;
  S.mode = m;
  if (m === 'route') S.grade = Math.round(roadGrade(camX) * 10) / 10;
  scheduleSend();
  return true;
}
function setErg(on) { S.erg = on; syncMode(); renderTarget(); render(); scheduleSend(); }
function setOffMode(m) { S.offMode = m; S.erg = false; S.mode = ''; syncMode(); renderTarget(); render(); }

function resetWorkout() { Object.assign(W, { idx: 0, stepT: 0, stepD: 0, elapsed: 0, done: false, target: null }); }
function syncWorkout() {
  const prev = W.target;
  W.target = woActive() ? stepWatts(woStep(), stepFrac(woStep())) : null;
  const changed = syncMode();
  if (!changed && S.mode === 'erg' && W.target !== prev) sendNow();
  renderTarget(); renderWorkout();
}
function woAdvance() {
  if (!woActive()) return;
  W.idx++; W.stepT = 0; W.stepD = 0;
  if (W.idx >= W.plan.steps.length) { W.done = true; toast(`Plan complete: ${W.plan.name}`); }
  syncWorkout();
}
function woTick(moving) {                                   // once a second, while riding
  if (!woActive() || S.paused || !moving) return;
  const st = woStep();
  W.stepT++; W.elapsed++; W.stepD += S.speed / 3.6;
  if ((st.dur === 'time' && W.stepT >= st.value) || (st.dur === 'distance' && W.stepD >= st.value)) woAdvance();
  else syncWorkout();
}

// Plans come from three places, all parsed in the browser (lib/plans.ts):
//   samples    bundled with the app (public/plans)
//   browser    files a guest added with Upload (IndexedDB "plan:<name>")
//   account    when signed in: Storage bucket "plans", one folder per user
// A plan in the account wins over a browser copy with the same name.
const SAMPLE_PLANS = ['Endurance 45.mrc', 'Over-Unders.fit', 'Sweet Spot 3x10.zwo', 'VO2 5x3.zwo'];
const planName = f => f.replace(/[^\w .()+-]/g, '_');          // a safe Storage key, same rule for upload and compare
W.localOnly = [];

const readPlan = async (name, body) => parsePlan(await new Response(body).arrayBuffer(), name);
async function samplePlans() {
  return Promise.all(SAMPLE_PLANS.map(async f => {
    try { const res = await fetch('/plans/' + encodeURIComponent(f)); if (!res.ok) throw 0; return { ...(await readPlan(f, await res.blob())), sample: true }; }
    catch { return { file: f, name: f, error: 'could not download' }; }
  }));
}
async function browserPlans() {
  try {
    const keys = await idb.keys('plan:');
    return Promise.all(keys.map(async k => ({ ...(await readPlan(k.slice(5), await idb.get(k))), browser: true })));
  } catch { return []; }
}
async function cloudPlans() {
  const { data, error } = await sb.storage.from('plans').list(user.id, { limit: 1000, sortBy: { column: 'name', order: 'asc' } });
  if (error) { toast('Could not load the plans in your account'); return []; }
  return Promise.all(data.filter(o => PLAN_RE.test(o.name)).map(async o => {
    const { data: blob, error } = await sb.storage.from('plans').download(`${user.id}/${o.name}`);
    return error ? { file: o.name, name: o.name, error: 'could not download' } : { ...(await readPlan(o.name, blob)), cloud: true };
  }));
}
// signed in: to the account; guest: into this browser
async function addPlan(name, body) {
  if (store !== 'cloud') {
    try { await idb.set('plan:' + planName(name), await new Response(body).arrayBuffer()); return true; }
    catch { toast(`Could not save ${name} in this browser`); return false; }
  }
  const { error } = await sb.storage.from('plans').upload(`${user.id}/${planName(name)}`, body, { upsert: true, contentType: 'application/octet-stream' });
  if (error) toast(`Could not upload ${name}: ${error.message}`);
  return !error;
}

async function loadPlans() {
  const sel = $('planSelect');
  const [samples, browser, cloud] = await Promise.all([samplePlans(), browserPlans(), store === 'cloud' ? cloudPlans() : []]);
  const have = new Set(cloud.map(p => p.file));
  const local = browser.filter(p => !have.has(p.file));
  W.localOnly = store === 'cloud' ? local.filter(p => !p.error) : [];
  const own = [...cloud, ...local];
  const mine = new Set(own.map(p => p.file));
  W.plans = [...own, ...samples.filter(p => !mine.has(p.file))]
    .sort((a, b) => (a.name || a.file).localeCompare(b.name || b.file, undefined, { sensitivity: 'base' }));
  const keep = W.preview?.file;
  const tag = p => p.error ? ' (could not read)' : p.sample ? ' · sample' : p.browser && store === 'cloud' ? ' · this browser' : '';
  sel.innerHTML = '<option value="">Choose a plan…</option>' + W.plans.map(p =>
    `<option value="${esc(p.file)}" ${p.error ? 'disabled' : ''}>${esc(p.name || p.file)}${tag(p)}</option>`).join('');
  W.preview = W.plans.find(p => p.file === keep && !p.error) || null;
  sel.value = W.preview?.file || '';
  const bad = W.plans.filter(p => p.error);
  if (bad.length) toast(`Could not read ${bad.map(p => p.file).join(', ')}: ${bad[0].error}`);
  const n = W.localOnly.length, b = $('btnPlanSync');
  b.hidden = !n; b.disabled = false;
  b.textContent = `Upload ${n} plan${n === 1 ? '' : 's'} from this browser to your account`;
  renderWorkout();
}

function renderWorkout() {
  const p = W.plan || W.preview, wo = woActive(), st = woStep();
  $('btnPlanGo').textContent = W.plan ? 'Unload' : 'Load plan';
  $('btnPlanGo').className = W.plan ? 'end' : 'go';
  $('btnPlanGo').disabled = !W.plan && !W.preview;
  $('btnPlanSkip').disabled = !wo;
  $('btnPlanSkip').textContent = wo && st?.dur === 'open' ? 'Next ▸' : 'Skip';
  $('planSelect').disabled = !!W.plan;
  $('planInfo').textContent = p
    ? `${fmtTime(Math.round(planTotal(p)))} · ${p.steps.length} steps${W.plan && !S.ride ? ' · starts with your ride' : ''}${W.done ? ' · done' : ''}${p.description ? ' · ' + p.description : ''}`
    : !W.plans.length ? 'No plans yet: press Upload to add FIT, ZWO, ERG or MRC files' : '';
  drawPlanChart(p);
  // Home: what the next ride starts with; Ride screen: the loaded plan's own small panel
  $('homePlan').textContent = W.plan ? `Plan: ${W.plan.name}${W.done ? ' · done' : S.ride ? ` · step ${Math.min(W.idx + 1, W.plan.steps.length)}/${W.plan.steps.length}` : ' · starts with your ride'}` : '';
  $('ridePlan').hidden = !W.plan;
  if (W.plan) {
    $('ridePlanName').textContent = W.plan.name;
    $('ridePlanState').textContent = W.done ? 'Done' : S.ride ? `Step ${Math.min(W.idx + 1, W.plan.steps.length)}/${W.plan.steps.length}` : 'Starts with your ride';
  }

  $('woTag').hidden = !wo;
  if (!wo) return;
  const next = W.plan.steps[W.idx + 1], nw = next && stepWatts(next);
  $('woStep').textContent = `${st.label} · ${W.idx + 1}/${W.plan.steps.length}`;
  $('woTarget').textContent = W.target == null ? 'Free ride' : W.target;
  $('woUnit').textContent = W.target == null ? '' : 'W';
  $('woLeft').textContent = st.dur === 'time' ? fmtTime(Math.max(0, Math.round(st.value - W.stepT)))
    : st.dur === 'distance' ? `${Math.max(0, Math.round(st.value - W.stepD))} m` : 'press Next';
  $('woNext').textContent = next ? `next ${next.label.toLowerCase()} ${nw == null ? 'free' : nw + ' W'}` : 'last step';
  let before = 0; for (let k = 0; k < W.idx; k++) before += visDur(W.plan.steps[k]);
  $('woBar').style.width = ((before + stepFrac(st) * visDur(st)) / planTotal(W.plan) * 100).toFixed(1) + '%';
  const d = $('woDelta');
  if (W.target != null && S.mode !== 'erg' && p3.length) {        // ERG off: show how close you are
    const now = Math.round(p3.reduce((a, b) => a + b, 0) / p3.length), diff = now - W.target;
    d.textContent = (diff >= 0 ? '+' : '−') + Math.abs(diff);
    d.className = 'wodelta ' + (Math.abs(diff) <= Math.max(8, W.target * .05) ? 'hit' : 'miss');
  } else d.textContent = '';
}

function drawPlanChart(p) {
  const c = $('planChart');
  c.style.display = p ? 'block' : 'none';
  if (!p) return;
  const [g, w, h] = fitCanvas(c);
  const rel = (st, v) => st.unit === 'w' ? v / S.ftp : v;
  const total = planTotal(p), top = Math.max(1.25, ...p.steps.map(st => st.free ? 0 : rel(st, Math.max(st.lo, st.hi)))) * 1.08;
  const y = v => h - v / top * h;
  let t = 0;
  p.steps.forEach(st => {
    const x0 = t / total * w, x1 = (t += visDur(st)) / total * w;
    const lo = st.free ? .45 : rel(st, st.lo), hi = st.free ? .45 : rel(st, st.hi);
    g.beginPath(); g.moveTo(x0, h); g.lineTo(x0, y(lo)); g.lineTo(x1, y(hi)); g.lineTo(x1, h); g.closePath();
    g.fillStyle = st.free ? '#e4d3ac' : zoneOf((lo + hi) / 2 * S.ftp)[2]; g.fill();
    g.strokeStyle = '#1f1d24'; g.lineWidth = 1; g.stroke();
  });
  if (W.plan === p && S.ride) {
    let before = 0; for (let k = 0; k < Math.min(W.idx, p.steps.length); k++) before += visDur(p.steps[k]);
    const st = p.steps[W.idx], x = (before + (st ? stepFrac(st) * visDur(st) : 0)) / total * w;
    g.fillStyle = '#1f1d2440'; g.fillRect(0, 0, x, h);
    g.fillStyle = '#1f1d24'; g.fillRect(x - 1, 0, 2, h);
  }
}

// =====================================================================
//  WORLD — procedural isometric diorama, drawn at low res then upscaled
// =====================================================================
const TW = 20, TH = 10, ZH = 10;          // buffer px: tile width / height, per height unit
const TILE_M = 5, EXAG = 3;               // a tile is 5 m; hills are drawn 3x taller than they ride
const WATER = -1.4, BASE = -4.2, ROAD_W = 0.75, RIDER_Y = 0.32;
const SEG = 240;                          // a biome lasts 240 tiles = 1.2 km
const DAY_KM = 24;                        // one full day / night cycle every 24 km

// inks: drawing always uses the day colours; the riso pass reprints them in the current palette
const PAL = [[239,232,216],[228,211,172],[127,155,214],[217,163,160],[159,181,143],[31,29,36],[164,190,228],[240,200,90]];
const PAPER = 0, CREAM = 1, BLUE = 2, PINK = 3, SAGE = 4, INK = 5, GRID = 6, LAMP = 7;
const PALETTES = {
  day:   PAL,
  dusk:  [[238,214,196],[222,186,150],[118,128,196],[212,138,140],[140,160,128],[31,29,36],[196,172,206],[250,215,120]],
  night: [[40,46,74],[70,74,108],[46,70,140],[110,80,118],[58,86,86],[12,12,22],[72,92,150],[246,214,130]],
};
const HEX = PAL.map(p => '#' + p.map(v => v.toString(16).padStart(2, '0')).join(''));

// colour -> ink lookup: snaps anti-aliasing back to flat inks
const LUT = new Uint8Array(32768);
for (let r = 0; r < 32; r++) for (let g = 0; g < 32; g++) for (let b = 0; b < 32; b++) {
  const R_ = r * 8 + 4, G_ = g * 8 + 4, B_ = b * 8 + 4;
  let best = 0;
  if (Math.max(R_, G_, B_) - Math.min(R_, G_, B_) < 30) best = (R_ * .3 + G_ * .59 + B_ * .11) < 128 ? INK : PAPER;
  else { let bd = 1e9; PAL.forEach((p, k) => { const d = (R_-p[0])**2 + (G_-p[1])**2 + (B_-p[2])**2; if (d < bd) { bd = d; best = k; } }); }
  LUT[r << 10 | g << 5 | b] = best;
}

function hash2(i, j) {
  let h = (Math.imul(i | 0, 374761393) + Math.imul(j | 0, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177); h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
function vnoise(x, y) {
  const i = Math.floor(x), j = Math.floor(y), fx = sm(x - i), fy = sm(y - j);
  const a = hash2(i, j), b = hash2(i + 1, j), c = hash2(i, j + 1), d = hash2(i + 1, j + 1);
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}

// ---------- biomes ----------
const BIOMES = {
  meadow: { name: 'Meadows',  amp: 5.2, off: .3,   road: 4.4, roadOff: 0,    terrace: 0, dens: .13, objs: { cone: 3, ball: 3, pylon: 2, tower: .6, zig: .5, arch: .4, house: 1.5 } },
  town:   { name: 'Town',     amp: 2.8, off: .5,   road: 3,   roadOff: .3,   terrace: 0, dens: .5,  objs: { house: 7, tower: 1, ball: 1.2, fountain: .5, lamp: 1.4 } },
  forest: { name: 'Forest',   amp: 5.6, off: .5,   road: 4.6, roadOff: .2,   terrace: 0, dens: .55, objs: { pine: 5, ball: 3, cone: 2, house: .15 } },
  lakes:  { name: 'Lakes',    amp: 4.6, off: -1.7, road: 2.6, roadOff: -1.3, terrace: 0, dens: .12, objs: { ball: 2, cone: 2, lighthouse: .4, house: .8, pylon: 1 } },
  farm:   { name: 'Farmland', amp: 2.2, off: .2,   road: 2.4, roadOff: .1,   terrace: 0, dens: .15, objs: { windmill: 1, hay: 3, house: 1, ball: 1, pylon: 1 } },
  mesa:   { name: 'Mesas',    amp: 4.2, off: .6,   road: 4,   roadOff: .5,   terrace: 1, dens: .13, objs: { mesa: 2, cactus: 4, pylon: 1.5, zig: .5, arch: .5 } },
  alpine: { name: 'Alpine',   amp: 4,   off: 1,    road: 3,     roadOff: 1,    terrace: 0, peaks: 1, dens: .3, objs: { pine: 6, rock: 2, house: .5, pylon: .7 } },
};
const BIOME_KEYS = Object.keys(BIOMES);
Object.values(BIOMES).forEach(b => { b.total = Object.values(b.objs).reduce((a, c) => a + c, 0); });
// The world is a chain of regions. Alpine regions are long (4-6 segments, ~5-7 km) so they can hold a real col.
const regions = [{ s: 0, n: 1, key: 'meadow' }];
const START = { s: -1e9, n: 1e9, key: 'meadow' };
function regionOfSeg(s) {
  if (s < 0) return START;
  for (let last = regions[regions.length - 1]; last.s + last.n <= s; last = regions[regions.length - 1]) {
    const s0 = last.s + last.n;
    let k = Math.floor(hash2(s0, 4242) * BIOME_KEYS.length);
    if (BIOME_KEYS[k] === last.key) k = (k + 1) % BIOME_KEYS.length;
    const key = BIOME_KEYS[k];
    regions.push({ s: s0, key, n: key === 'alpine' ? 4 + Math.floor(hash2(s0, 99) * 3) : 1 + Math.floor(hash2(s0, 77) * 2) });
  }
  let lo = 0, hi = regions.length - 1;                    // binary search
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (regions[m].s <= s) lo = m; else hi = m - 1; }
  return regions[lo];
}
const biomeOfSeg = s => regionOfSeg(s).key;

// Climb layer: one col per Alpine region, in real metres. Up for ~55-62% of the region at
// 6.5-9% average with uneven ramps, then down. It lifts everything at that x, road and land alike.
function climbProfile(r) {
  const L = r.n * SEG, up = Math.round(L * (.55 + hash2(r.s, 5) * .07)), g = .06 + hash2(r.s, 6) * .022;
  const raw = new Float64Array(L + 1);
  for (let k = 1, acc = 0; k <= L; k++) {
    const wob = (vnoise((r.s * SEG + k) / 45, 21.7) - .5) * 2;          // steeper and easier ramps
    let gr;
    if (k <= up) { const u = k / up; gr = sm(clamp(u / .08, 0, 1)) * sm(clamp((1 - u) / .08, 0, 1)) * (1 + .22 * wob); }
    else { const u = (k - up) / (L - up); gr = -sm(clamp(u / .1, 0, 1)) * sm(clamp((1 - u) / .1, 0, 1)) * (1 + .2 * wob); }
    raw[k] = acc += gr;
  }
  const peakM = g * up * TILE_M, top = raw[up], drop = raw[up] - raw[L], toUnits = EXAG / TILE_M;
  r.prof = Float64Array.from(raw, (v, k) => (k <= up ? v / top * peakM : peakM - (top - v) / drop * peakM) * toUnits);
  Object.assign(r, { up, peakM, g });
}
function C(x) {
  const r = regionOfSeg(Math.floor(x / SEG));
  if (r.key !== 'alpine') return 0;
  if (!r.prof) climbProfile(r);
  const k = clamp(x - r.s * SEG, 0, r.n * SEG), i = Math.min(Math.floor(k), r.n * SEG - 1);
  return lerp(r.prof[i], r.prof[i + 1], k - i);
}
// what's left of the current (or next) col, for the HUD
function climbInfo(x) {
  for (const probe of [x, x + 400]) {                          // here, or starting within 2 km
    const r = regionOfSeg(Math.floor(probe / SEG));
    if (r.key !== 'alpine') continue;
    if (!r.prof) climbProfile(r);
    const k = x - r.s * SEG;
    if (k >= r.up) continue;
    const leftM = (r.up - Math.max(k, 0)) * TILE_M, gainM = (r.prof[r.up] - C(Math.max(x, r.s * SEG))) * TILE_M / EXAG;
    return k < 0
      ? `Col in ${(-k * TILE_M / 1000).toFixed(1)} km: ${(r.up * TILE_M / 1000).toFixed(1)} km at ${(r.g * 100).toFixed(1)}%`
      : `Summit in ${(leftM / 1000).toFixed(1)} km · +${Math.round(gainM)} m · avg ${(gainM / leftM * 100).toFixed(1)}%`;
  }
  return null;
}
// smooth terrain parameters across biome borders
function params(x) {
  const s = Math.floor(x / SEG), t = x / SEG - s, a = BIOMES[biomeOfSeg(s)], b = BIOMES[biomeOfSeg(s + 1)];
  const k = sm(clamp((t - .88) / .12, 0, 1));
  return { amp: lerp(a.amp, b.amp, k), off: lerp(a.off, b.off, k), road: lerp(a.road, b.road, k), roadOff: lerp(a.roadOff, b.roadOff, k), terrace: lerp(a.terrace, b.terrace, k), peaks: lerp(a.peaks || 0, b.peaks || 0, k) };
}
// ragged border for colours and objects
function biomeAt(x, y) {
  const s = Math.floor(x / SEG), t = x / SEG - s + (vnoise(x / 4, y / 4) - .5) * .05;
  return biomeOfSeg(t >= .94 ? s + 1 : s);
}

function roadRaw(x, p = params(x)) { return (vnoise(x / 30, 7.31) - .5) * p.road + (vnoise(x / 10, 3.77) - .5) * 1.1 + p.roadOff; }
const roadH = x => Math.max(WATER + .5, roadRaw(x));      // the deck: bridges where the land drops away
function H(x, y) {
  const p = params(x), r = roadRaw(x, p);
  let t = (vnoise(x / 12 + 31, y / 12 + 17) - .5) * 2 * p.amp / 2 + (vnoise(x / 5, y / 5 + 9) - .5) * 1.2 + p.off;
  if (p.peaks > 0) {
    // mountain ranges: a broad mask makes massifs, a ridged noise sharpens them into peaks.
    // Full height behind the road, low foothills in front so they never hide the rider.
    const m = Math.max(0, vnoise(x / 9 + 300, y / 9 + 50) - .4) / .6;
    const ridge = 1 - Math.abs(vnoise(x / 3.5 + 77, y / 3.5 - 11) * 2 - 1);
    const side = y < 0 ? 1 : .3;
    t += p.peaks * side * (m ** 1.3 * 6.5 + m * ridge * 1.6) * sm(clamp((Math.abs(y) - 1.8) / 3, 0, 1));
  }
  if (p.terrace > 0) {
    const s = t / .8, f = s - Math.floor(s);
    t = lerp(t, (Math.floor(s) + sm(clamp((f - .42) / .16, 0, 1))) * .8, p.terrace);
  }
  return r + (t - r) * sm(clamp((Math.abs(y) - 1.1) / 3.2, 0, 1));
}
const Hs = (x, y) => Math.max(H(x, y), WATER);
const elev = x => roadH(x) + C(x);                         // what you actually ride: rollers + cols
const roadGrade = x => clamp((elev(x + .5) - elev(x - .5)) / EXAG * 100, -15, 15);
const worldKm = () => camX * TILE_M / 1000;
// Explore: a free camera for reviewing the world; never touches camX or the ride log
const EX = { on: false, x: 0, kmh: 150, part: 'auto', paused: false };
const viewX = () => EX.on ? EX.x : camX;
function dayPart(x = viewX()) {
  if (EX.on && EX.part !== 'auto') return EX.part;
  const p = (x * TILE_M / 1000 / DAY_KM + .05) % 1;
  return p < .5 ? 'day' : p < .58 ? 'dusk' : p < .92 ? 'night' : 'dawn';
}

// --- canvases ---
const view = $('world'), vctx = view.getContext('2d');
const buf = document.createElement('canvas'), bx = buf.getContext('2d', { willReadFrequently: true });
let BW = 0, BH = 0, SCALE = 2, L = 7, B = 4, F = 12, grain = null, idx = null, out = null;
let camX = 0, rc = 0, ox = 0, oy = 0, crank = 0, wheel = 0, T = 0, SH = false, lit = false;

// halftone tones per ink: [flat, light dots, heavy dots]
function pat(c, dots) {
  const pc = document.createElement('canvas'); pc.width = pc.height = 4;
  const g = pc.getContext('2d'); g.fillStyle = HEX[c]; g.fillRect(0, 0, 4, 4);
  g.fillStyle = HEX[INK]; dots.forEach(([x, y]) => g.fillRect(x, y, 1, 1));
  return bx.createPattern(pc, 'repeat');
}
const TONE = PAL.map((_, c) => [HEX[c], pat(c, [[0,0],[2,2]]), pat(c, [[0,0],[2,0],[0,2],[2,2]])]);

function resizeWorld() {
  const box = $('worldBox');
  const w = box.clientWidth, h = box.clientHeight;
  SCALE = w > 1500 ? 3 : 2;
  BW = Math.max(160, Math.floor(w / SCALE)); BH = Math.max(140, Math.floor(h / SCALE));
  buf.width = view.width = BW; buf.height = view.height = BH;
  view.style.width = BW * SCALE + 'px'; view.style.height = BH * SCALE + 'px';
  const Tn = Math.floor(Math.min((BW - 24) / (TW / 2), (BH - 90) / (TH / 2)));
  L = clamp(Math.round(Tn * .24), 3, 9);
  B = Math.max(2, Math.round(Tn * .14));
  F = Math.max(4, Tn - B - 2 * L);
  grain = new Float32Array(BW * BH).map(Math.random);
  idx = new Uint8Array(BW * BH);
  out = vctx.createImageData(BW, BH);
}
new ResizeObserver(resizeWorld).observe($('worldBox'));

// projection: x runs along the road (up-right), y across it (down-right), z up
// Heights are drawn relative to the rider (cRef), so a 300 m col tilts the diorama instead of leaving the screen.
let cRef = 0;
function P(x, y, z) {
  const dx = x - rc, zz = z + C(x) - cRef;
  return [Math.round(ox + (dx + y) * TW / 2) + .5, Math.round(oy + (y - dx) * TH / 2 - zz * ZH) + .5];
}
function path(pts) { bx.beginPath(); pts.forEach((p, k) => k ? bx.lineTo(p[0], p[1]) : bx.moveTo(p[0], p[1])); }
function tone(c, n) {
  const v = (-.6 * n[1] + .8 * n[2]) / Math.hypot(n[0], n[1], n[2]);   // light from upper-left
  return TONE[c][v > .5 ? 0 : v > -.2 ? 1 : 2];
}
function face(wpts, c, n, stroke = true) {
  path(wpts.map(p => P(p[0], p[1], p[2]))); bx.closePath();
  if (SH) { bx.fillStyle = HEX[INK]; bx.fill(); return; }
  bx.fillStyle = n ? tone(c, n) : HEX[c]; bx.fill();
  if (stroke) { bx.strokeStyle = HEX[INK]; bx.lineWidth = 1; bx.stroke(); }
}
function windowQuad(wpts) { if (SH) return; path(wpts.map(p => P(...p))); bx.closePath(); bx.fillStyle = HEX[lit ? LAMP : INK]; bx.fill(); }
function line(wpts, c = INK, w = 1) { path(wpts.map(p => P(...p))); bx.strokeStyle = HEX[c]; bx.lineWidth = w; bx.stroke(); }
function node(p, fill = PAPER) {
  const [sx, sy] = P(...p), x = Math.floor(sx) - 1, y = Math.floor(sy) - 1;
  bx.fillStyle = HEX[INK]; bx.fillRect(x - 1, y - 1, 4, 4); bx.fillStyle = HEX[fill]; bx.fillRect(x, y, 2, 2);
}

// --- toy blocks ---
function box(x0, y0, z0, x1, y1, z1, c) {
  face([[x0,y0,z0],[x0,y1,z0],[x0,y1,z1],[x0,y0,z1]], c, [-1,0,0]);
  face([[x0,y1,z0],[x1,y1,z0],[x1,y1,z1],[x0,y1,z1]], c, [0,1,0]);
  face([[x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1]], c, [0,0,1]);
}
function gable(x0, y0, x1, y1, z, h, c, wall, alongX) {
  const zt = z + h;
  if (alongX) {
    const ym = (y0 + y1) / 2;
    face([[x0,y0,z],[x1,y0,z],[x1,ym,zt],[x0,ym,zt]], c, [0,-h,ym-y0]);
    face([[x0,y0,z],[x0,y1,z],[x0,ym,zt]], wall, [-1,0,0]);
    face([[x0,y1,z],[x1,y1,z],[x1,ym,zt],[x0,ym,zt]], c, [0,h,y1-ym]);
  } else {
    const xm = (x0 + x1) / 2;
    face([[x1,y0,z],[x1,y1,z],[xm,y1,zt],[xm,y0,zt]], c, [h,0,x1-xm]);
    face([[x0,y0,z],[x0,y1,z],[xm,y1,zt],[xm,y0,zt]], c, [-h,0,xm-x0]);
    face([[x0,y1,z],[x1,y1,z],[xm,y1,zt]], wall, [0,1,0]);
  }
}
function cyl(x, y, z0, z1, r, c, cap = true) {
  const t = P(x, y, z1), b = P(x, y, z0), rx = r * TW * .7071, ry = r * TH * .7071;
  bx.beginPath(); bx.moveTo(t[0] - rx, t[1]); bx.lineTo(b[0] - rx, b[1]);
  bx.ellipse(b[0], b[1], rx, ry, 0, Math.PI, 0, true); bx.lineTo(t[0] + rx, t[1]); bx.closePath();
  if (SH) { bx.fillStyle = HEX[INK]; bx.fill(); bx.beginPath(); bx.ellipse(t[0], t[1], rx, ry, 0, 0, 7); bx.fill(); return; }
  bx.fillStyle = TONE[c][1]; bx.fill();
  bx.save(); bx.clip(); bx.fillStyle = TONE[c][2]; bx.fillRect(b[0] + rx * .25, t[1] - ry - 2, rx * 2, b[1] - t[1] + ry * 2 + 4); bx.restore();
  bx.strokeStyle = HEX[INK]; bx.lineWidth = 1; bx.stroke();
  if (cap) { bx.beginPath(); bx.ellipse(t[0], t[1], rx, ry, 0, 0, 7); bx.fillStyle = TONE[c][0]; bx.fill(); bx.stroke(); }
}
function cone(x, y, z0, h, r, c) {
  const a = P(x, y, z0 + h), b = P(x, y, z0), rx = r * TW * .7071, ry = r * TH * .7071;
  bx.beginPath(); bx.moveTo(a[0], a[1]); bx.lineTo(b[0] + rx, b[1]);
  bx.ellipse(b[0], b[1], rx, ry, 0, 0, Math.PI, false); bx.closePath();
  if (SH) { bx.fillStyle = HEX[INK]; bx.fill(); return; }
  bx.fillStyle = TONE[c][1]; bx.fill();
  bx.save(); bx.clip(); bx.fillStyle = TONE[c][2]; bx.fillRect(a[0] + 1, a[1], rx + 2, b[1] - a[1] + ry + 2); bx.restore();
  bx.strokeStyle = HEX[INK]; bx.lineWidth = 1; bx.stroke();
}
function ball(x, y, zc, r, c) {
  const [sx, sy] = P(x, y, zc), rs = Math.max(2, Math.round(r * TW * .72));
  bx.beginPath(); bx.arc(sx, sy, rs, 0, 7);
  if (SH) { bx.fillStyle = HEX[INK]; bx.fill(); return; }
  bx.fillStyle = TONE[c][2]; bx.fill();
  bx.save(); bx.clip();
  bx.beginPath(); bx.arc(sx - rs * .3, sy - rs * .3, rs, 0, 7); bx.fillStyle = TONE[c][1]; bx.fill();
  bx.beginPath(); bx.arc(sx - rs * .5, sy - rs * .5, rs * .8, 0, 7); bx.fillStyle = TONE[c][0]; bx.fill();
  bx.restore();
  bx.beginPath(); bx.arc(sx, sy, rs, 0, 7); bx.strokeStyle = HEX[INK]; bx.lineWidth = 1; bx.stroke();
}

// --- procedural placement ---
const TOPS = { house: 1.2, tower: 2.2, zig: 1.05, arch: 1, pylon: 1.9, cone: 1.1, ball: 1, pine: 1.3, fountain: .5, lamp: 1,
  lighthouse: 2.3, windmill: 1.6, hay: .3, mesa: 1.8, cactus: .7, rock: .5, boat: .6 };
const LINKED = new Set(['pylon', 'tower', 'lighthouse']);
const objCache = new Map();
function objAt(i, j) {
  const k = i + ',' + j;
  if (objCache.has(k)) return objCache.get(k).o;
  const o = genObj(i, j);
  objCache.set(k, { i, o });
  return o;
}
function genObj(i, j) {
  if (Math.abs(j + .5) < 2) return null;
  const hs = [H(i, j), H(i + 1, j), H(i + 1, j + 1), H(i, j + 1)];
  const lo = Math.min(...hs), hi = Math.max(...hs);
  const r = hash2(i * 3 + 11, j * 5 + 7), r2 = hash2(i + 91, j - 37), r3 = hash2(i * 13 - 5, j * 7 + 3);
  const mk = type => ({ type, i, j, x: i + .5, y: j + .5, z: type === 'boat' ? WATER : lo, r, r2, top: TOPS[type], link: LINKED.has(type) });
  if (hi < WATER - .1) return r < .03 ? mk('boat') : null;
  if (lo < WATER + .05 || hi - lo > .7) return null;
  const key = biomeAt(i + .5, j + .5), bm = BIOMES[key];
  if (key === 'meadow' && vnoise(i / 16 + 200, j / 16 + 90) > .63 && r < .35) return mk('house');   // hamlets
  if (r >= bm.dens) return null;
  let w = r3 * bm.total;
  for (const [type, weight] of Object.entries(bm.objs)) { if ((w -= weight) < 0) return mk(type); }
  return null;
}
const pick = (arr, r) => arr[Math.floor(r * arr.length) % arr.length];

function drawObj(o, g) {
  const { x, y, z, r, r2 } = o, Z = v => z + v * g;
  switch (o.type) {
    case 'house': {
      const w = .26 + r2 * .12, d = .24 + (r * 7 % 1) * .1, h = .4 + (r * 13 % 1) * .4;
      const wall = pick([CREAM, PINK, BLUE, PAPER], r2), roof = pick([PINK, BLUE, SAGE, CREAM], r * 5 % 1);
      box(x - w, y - d, z, x + w, y + d, Z(h), wall);
      if (g > .9) {
        const wz = Z(h * .35), wz2 = Z(h * .65);
        windowQuad([[x - w * .5, y + d, wz], [x - w * .15, y + d, wz], [x - w * .15, y + d, wz2], [x - w * .5, y + d, wz2]]);
        windowQuad([[x + w * .15, y + d, wz], [x + w * .5, y + d, wz], [x + w * .5, y + d, wz2], [x + w * .15, y + d, wz2]]);
        if (!SH) { path([[x - w, y - d * .25, z], [x - w, y + d * .25, z], [x - w, y + d * .25, Z(h * .6)], [x - w, y - d * .25, Z(h * .6)]].map(p => P(...p))); bx.closePath(); bx.fillStyle = HEX[INK]; bx.fill(); }
      }
      gable(x - w - .05, y - d - .05, x + w + .05, y + d + .05, Z(h), .34 * g, roof, wall, r2 < .5);
      if (r * 31 % 1 < .3) box(x + w * .3, y - d * .4, Z(h + .05), x + w * .3 + .1, y - d * .4 + .1, Z(h + .4), CREAM);
      break;
    }
    case 'tower': {
      const h = 1.4 + r2 * .5, c = pick([CREAM, BLUE, PINK], r2);
      cyl(x, y, z, Z(h), .26, c);
      if (r * 9 % 1 < .5) cone(x, y, Z(h), .55 * g, .3, pick([PINK, SAGE, BLUE], r)); else box(x - .3, y - .3, Z(h), x + .3, y + .3, Z(h + .14), PAPER);
      break;
    }
    case 'zig': {
      const cs = [CREAM, PINK, BLUE, SAGE];
      [.44, .32, .2].forEach((s, k) => box(x - s, y - s, Z(k * .35), x + s, y + s, Z(k * .35 + .35), cs[(k + Math.floor(r2 * 4)) % 4]));
      break;
    }
    case 'arch': {
      const c = pick([BLUE, PINK, CREAM], r2);
      box(x - .42, y - .14, z, x - .22, y + .14, Z(.8), c);
      box(x + .22, y - .14, z, x + .42, y + .14, Z(.8), c);
      box(x - .48, y - .18, Z(.8), x + .48, y + .18, Z(1), c);
      break;
    }
    case 'pylon': {
      box(x - .05, y - .05, z, x + .05, y + .05, Z(1.8), PAPER);
      box(x - .3, y - .05, Z(1.55), x + .3, y + .05, Z(1.65), PAPER);
      box(x - .1, y - .1, Z(1.8), x + .1, y + .1, Z(1.9), lit ? LAMP : PINK);
      break;
    }
    case 'cone': {
      box(x - .06, y - .06, z, x + .06, y + .06, Z(.25), CREAM);
      cone(x, y, Z(.18), .9 * g, .3, SAGE);
      break;
    }
    case 'pine': {
      box(x - .05, y - .05, z, x + .05, y + .05, Z(.2), CREAM);
      cone(x, y, Z(.15), .6 * g, .34, SAGE);
      cone(x, y, Z(.55), .6 * g, .25, SAGE);
      break;
    }
    case 'ball': {
      box(x - .06, y - .06, z, x + .06, y + .06, Z(.45), CREAM);
      ball(x, y, Z(.65), .32 * Math.max(.3, g), SAGE);
      break;
    }
    case 'fountain': {
      cyl(x, y, z, Z(.18), .36, CREAM);
      cyl(x, y, Z(.18), Z(.2), .29, BLUE);
      cyl(x, y, Z(.2), Z(.45), .06, PAPER);
      break;
    }
    case 'lamp': {
      box(x - .03, y - .03, z, x + .03, y + .03, Z(.9), PAPER);
      box(x - .08, y - .08, Z(.9), x + .08, y + .08, Z(1), lit ? LAMP : CREAM);
      break;
    }
    case 'lighthouse': {
      for (let k = 0; k < 4; k++) cyl(x, y, Z(k * .45), Z((k + 1) * .45), .22 - k * .02, k % 2 ? PAPER : PINK);
      box(x - .12, y - .12, Z(1.8), x + .12, y + .12, Z(2), lit ? LAMP : BLUE);
      cone(x, y, Z(2), .3 * g, .18, PINK);
      break;
    }
    case 'windmill': {
      box(x - .2, y - .2, z, x + .2, y + .2, Z(.9), CREAM);
      windowQuad([[x - .06, y + .2, Z(.4)], [x + .06, y + .2, Z(.4)], [x + .06, y + .2, Z(.6)], [x - .06, y + .2, Z(.6)]]);
      gable(x - .24, y - .24, x + .24, y + .24, Z(.9), .3 * g, PINK, CREAM, true);
      if (g > .6) {
        const hub = [x, y + .3, Z(.95)], a0 = T * 1.3 + r * 6;
        for (let k = 0; k < 4; k++) {
          const a = a0 + k * Math.PI / 2, c = Math.cos(a), s = Math.sin(a), pc = -s * .07, ps = c * .07;
          const at = d => [x + c * d, y + .3, hub[2] + s * d];
          face([at(.18), at(.6), [x + c * .6 + pc, y + .3, hub[2] + s * .6 + ps], [x + c * .18 + pc, y + .3, hub[2] + s * .18 + ps]], PAPER, null);
          line([hub, at(.6)]);
        }
        if (!SH) node(hub, PINK);
      }
      break;
    }
    case 'hay': {
      cyl(x - .12, y - .1, z, Z(.22), .15, CREAM);
      if (r2 < .6) cyl(x + .16, y + .12, z, Z(.22), .15, CREAM);
      break;
    }
    case 'mesa': {
      const h = 1 + r2 * .8;
      box(x - .46, y - .46, z, x + .46, y + .46, Z(h * .6), PINK);
      box(x - .32, y - .34, Z(h * .6), x + .3, y + .32, Z(h), r < .5 ? CREAM : PINK);
      break;
    }
    case 'cactus': {
      box(x - .06, y - .06, z, x + .06, y + .06, Z(.7), SAGE);
      box(x + .06, y - .04, Z(.32), x + .2, y + .04, Z(.4), SAGE);
      box(x + .14, y - .04, Z(.4), x + .2, y + .04, Z(.58), SAGE);
      if (r2 < .5) { box(x - .18, y - .04, Z(.42), x - .06, y + .04, Z(.48), SAGE); box(x - .18, y - .04, Z(.48), x - .12, y + .04, Z(.62), SAGE); }
      break;
    }
    case 'rock': {
      box(x - .3, y - .22, z, x + .2, y + .25, Z(.3), CREAM);
      box(x - .15, y - .12, Z(.3), x + .12, y + .1, Z(.5), PAPER);
      break;
    }
    case 'boat': {
      const zb = WATER + (Math.sin(T * 2 + r * 20) > .6 ? .06 : 0), c = pick([PINK, BLUE, CREAM, PAPER], r2);
      box(x - .28, y - .1, zb - .02, x + .28, y + .1, zb + .1, c);
      face([[x - .05, y, zb + .12], [x + .22, y, zb + .12], [x - .05, y, zb + .62]], PAPER, null);
      line([[x - .06, y, zb + .1], [x - .06, y, zb + .66]]);
      break;
    }
  }
}

// --- rider: a little toy cyclist ---
function drawRider() {
  const x0 = rc, zr = roadH(rc), s = roadH(rc + .5) - roadH(rc - .5);
  const W = (u, w, y = RIDER_Y) => [x0 + u, y, zr + w + u * s];
  const ink = HEX[INK];
  const seg = (a, b, w, c = INK) => line([W(...a), W(...b)], SH ? INK : c, w);
  const wheelAt = (u) => {
    const pts = []; for (let k = 0; k < 18; k++) { const t = k / 18 * Math.PI * 2; pts.push(P(...W(u + .3 * Math.cos(t), .3 + .3 * Math.sin(t)))); }
    path(pts); bx.closePath();
    if (SH) { bx.fillStyle = ink; bx.fill(); return; }
    bx.fillStyle = HEX[PAPER]; bx.fill(); bx.strokeStyle = ink; bx.lineWidth = 1.6; bx.stroke();
    for (let k = 0; k < 2; k++) { const t = wheel + k * Math.PI / 2; seg([u - .28 * Math.cos(t), .3 - .28 * Math.sin(t)], [u + .28 * Math.cos(t), .3 + .28 * Math.sin(t)], 1); }
  };
  const bb = [-.02, .3], hip = [-.18, .88], shoulder = [.18, 1.18], bar = [.36, .82];
  const pedal = a => [bb[0] + .14 * Math.cos(a), bb[1] + .14 * Math.sin(a)];
  const knee = (h, p) => {
    const L_ = .36, du = p[0] - h[0], dw = p[1] - h[1], d0 = Math.hypot(du, dw), d = Math.min(d0, 2 * L_ - .001);
    const hh = Math.sqrt(L_ * L_ - d * d / 4), mu = h[0] + du / d0 * d / 2, mw = h[1] + dw / d0 * d / 2;
    const nu = -dw / d0, nw = du / d0, k1 = [mu + nu * hh, mw + nw * hh], k2 = [mu - nu * hh, mw - nw * hh];
    return k1[0] > k2[0] ? k1 : k2;
  };
  const leg = a => { const p = pedal(a), k = knee(hip, p); seg(hip, k, 2.2); seg(k, p, 2.2); };
  const frame = [[[-.48, .3], bb], [bb, [-.2, .82]], [[-.2, .82], [-.48, .3]], [bb, [.33, .7]], [[-.2, .82], [.33, .74]], [[.33, .74], [.5, .3]]];

  leg(crank + Math.PI);                                     // far leg
  wheelAt(-.48); wheelAt(.5);
  frame.forEach(([a, b]) => seg(a, b, 1.8, PINK));
  if (!SH) frame.forEach(([a, b]) => seg(a, b, .6, INK));
  seg([.3, .74], bar, 2);
  seg(hip, shoulder, 5, INK); if (!SH) seg(hip, shoulder, 3, BLUE);   // jersey
  seg(shoulder, bar, 1.8);                                            // arm
  leg(crank);                                                         // near leg
  box(...W(.2, 1.22, RIDER_Y - .1), ...W(.4, 1.4, RIDER_Y + .1), PINK); // toy-block head
  if (lit && !SH) node(W(.44, .8), LAMP);                             // headlight
}

// --- links: thin schematic wires with square nodes ---
function drawLinks(list) {
  const nodes = list.filter(e => e.o?.link && e.g > .6).map(e => ({ x: e.o.x, y: e.o.y, z: e.o.z + e.o.top * e.g })).sort((a, b) => a.x - b.x);
  for (let k = 0; k + 1 < nodes.length; k++) {
    const a = nodes[k], b = nodes[k + 1];
    if (b.x - a.x > 10) continue;
    const cz = Math.max(a.z, b.z) + .3;
    line([[a.x, a.y, a.z], [a.x, a.y, cz], [b.x, a.y, cz], [b.x, b.y, cz], [b.x, b.y, b.z]]);
    node([a.x, a.y, a.z]); node([b.x, a.y, cz]); node([b.x, b.y, b.z]);
  }
}

function tileColor(i, j, raw) {
  if (raw.every(h => h <= WATER + .02)) return BLUE;
  if (Math.abs(j + .5) < 1.2) return PAPER;
  const f = vnoise(i / 7 + 40, j / 7 - 30), hm = (raw[0] + raw[1] + raw[2] + raw[3]) / 4;
  switch (biomeAt(i + .5, j + .5)) {
    case 'town':   return f < .22 ? PINK : f > .72 ? SAGE : CREAM;
    case 'forest': return f < .28 ? PAPER : SAGE;
    case 'lakes':  return hm < WATER + .35 ? CREAM : f > .55 ? SAGE : PAPER;
    case 'farm':   return [SAGE, CREAM, PINK, SAGE, PAPER][Math.floor(hash2(Math.floor(i / 4), Math.floor(j / 3) + 77) * 5)];
    case 'mesa':   return f > .6 ? PINK : CREAM;
    case 'alpine': {                                          // meadow → rock → snow caps
      const steep = Math.max(...raw) - Math.min(...raw);
      return hm > 4.6 ? PAPER : hm > 3.2 || steep > 1.1 ? CREAM : SAGE;
    }
    default:
      if (vnoise(i / 16 + 200, j / 16 + 90) > .63) return CREAM;
      return f > .64 ? SAGE : f < .12 ? PINK : PAPER;
  }
}

let currentPart = '';
function drawWorld() {
  rc = Math.round(viewX() * 10) / 10;                                // move in whole-pixel steps
  cRef = C(rc);
  const lift = (C(rc + F) - C(rc - B)) / 2;                          // on a col, recentre the tilted slab
  ox = Math.round(BW / 2 - (F - B) * TW / 4);
  oy = Math.round(BH / 2 + (F - B) * TH / 4 + 8 + lift * ZH);
  const part = dayPart(); lit = part !== 'day';
  if (part !== currentPart) {
    currentPart = part;
    const pp = PALETTES[part === 'dawn' ? 'dusk' : part][PAPER];
    $('worldBox').style.background = `rgb(${pp})`;
  }
  const wx = ox - rc * TW / 2, wy = oy + rc * TH / 2 + cRef * ZH;     // keep halftone screens glued to the world
  TONE.forEach(t => { const m = new DOMMatrix([1, 0, 0, 1, Math.round(wx), Math.round(wy)]); t[1].setTransform(m); t[2].setTransform(m); });

  const x0 = rc - B, x1 = rc + F, y0 = -L, y1 = L;
  bx.fillStyle = HEX[PAPER]; bx.fillRect(0, 0, BW, BH);

  const samples = (a, b) => { const s = [a]; for (let v = Math.floor(a) + 1; v < b; v++) s.push(v); s.push(b); return s; };
  const ys = samples(y0, y1), xs = samples(x0, x1);
  const topLoop = [
    ...xs.map(x => [x, y0, Hs(x, y0)]), ...ys.map(y => [x1, y, Hs(x1, y)]),
    ...xs.slice().reverse().map(x => [x, y1, Hs(x, y1)]), ...ys.slice().reverse().map(y => [x0, y, Hs(x0, y)]),
  ];
  const rear = [...ys.map(y => [x0, y, Hs(x0, y)]), [x0, y1, BASE], [x0, y0, BASE]];
  const right = [...xs.map(x => [x, y1, Hs(x, y1)]), [x1, y1, BASE], [x0, y1, BASE]];

  // diorama slab + its hard drop shadow
  bx.save(); bx.translate(5, 5); SH = true;
  face(topLoop, INK, [0,0,1]); face(rear, INK, [-1,0,0]); face(right, INK, [0,1,0]);
  SH = false; bx.restore();
  face(rear, PINK, [-1,0,0]); face(right, PINK, [0,1,0]);
  face([[x0,y0,BASE+.7],[x0,y1,BASE+.7],[x0,y1,BASE],[x0,y0,BASE]], CREAM, [-1,0,0]);
  face([[x0,y1,BASE+.7],[x1,y1,BASE+.7],[x1,y1,BASE],[x0,y1,BASE]], CREAM, [0,1,0]);

  // terrain, back to front, with the blueprint grid riding over the hills
  const i0 = Math.floor(x0), i1 = Math.ceil(x1);
  for (let d = y0 - (i1 - 1); d <= y1 - 1 - i0; d++) {
    for (let i = i0; i < i1; i++) {
      const j = d + i; if (j < y0 || j >= y1) continue;
      const xa = Math.max(i, x0), xb = Math.min(i + 1, x1); if (xb - xa < 1e-3) continue;
      const raw = [H(xa, j), H(xb, j), H(xb, j + 1), H(xa, j + 1)], h = raw.map(v => Math.max(v, WATER));
      const c = tileColor(i, j, raw);
      const fx = ((h[1] + h[2]) - (h[0] + h[3])) / 2 / (xb - xa), fy = ((h[3] + h[2]) - (h[0] + h[1])) / 2;
      face([[xa,j,h[0]],[xb,j,h[1]],[xb,j+1,h[2]],[xa,j+1,h[3]]], c, [-fx,-fy,1], false);
      if (c === BLUE) {
        if (hash2(i * 7, j * 3) < .3 && xa === i && xb === i + 1) {
          const sh = Math.sin(T * 1.5 + i + j) > 0 ? .1 : 0;                 // ripples shimmer
          line([[i + .25 + sh, j + .5, WATER], [i + .6 + sh, j + .5, WATER]], PAPER);
        }
      } else {
        line([[xa, j, h[0]], [xb, j, h[1]]], GRID);
        if (xa === i) line([[xa, j, h[0]], [xa, j + 1, h[3]]], GRID);
        if ((c === SAGE || c === PINK) && biomeAt(i + .5, j + .5) === 'farm')   // crop furrows
          line([[xa, j + .5, (h[0] + h[3]) / 2], [xb, j + .5, (h[1] + h[2]) / 2]], INK);
      }
    }
  }
  line([...topLoop, topLoop[0]]);

  // bridge pillars (under the deck), then the road deck
  const rx = []; for (let x = x0; x < x1; x += .5) rx.push(x); rx.push(x1);
  const gap = x => roadH(x) - Math.max(H(x, 0), WATER);
  for (let k = Math.ceil(x0); k < x1; k++) if (gap(k) > .25) {
    const dz = roadH(k) - .15;
    for (const py of [-.55, .55]) box(k - .08, py - .08, Math.max(H(k, py), WATER), k + .08, py + .08, dz, CREAM);
  }
  for (let n = 0; n + 1 < rx.length; n++) {
    const a = rx[n], b = rx[n + 1];
    if (gap(a) > .2 && gap(b) > .2) face([[a, ROAD_W, roadH(a)], [b, ROAD_W, roadH(b)], [b, ROAD_W, roadH(b) - .15], [a, ROAD_W, roadH(a) - .15]], PINK, [0,1,0]);
  }
  const le = rx.map(x => [x, -ROAD_W, roadH(x)]), ri = rx.map(x => [x, ROAD_W, roadH(x)]);
  face([...le, ...ri.slice().reverse()], CREAM, [0,0,1], false);
  line(le); line(ri);
  for (let k = Math.ceil(x0); k < x1 - .45; k++) line([[k, 0, roadH(k)], [k + .45, 0, roadH(k + .45)]]);

  // objects, railings and rider sorted by depth; shadows first
  const list = [];
  for (let i = Math.ceil(x0); i <= Math.floor(x1) - 1; i++) for (let j = y0; j < y1; j++) {
    const o = objAt(i, j); if (!o) continue;
    const g = sm(clamp(Math.min((x1 - (i + 1)) / 1.6, (i - x0) / 1.0), 0, 1));
    if (g > .03) list.push({ o, g, d: j - i });
  }
  for (let k = Math.ceil(x0); k < x1 - 1; k++) if (gap(k) > .2 && gap(k + 1) > .2)
    for (const ry of [-ROAD_W, ROAD_W]) list.push({ rail: [k, ry], d: ry - (k + .5) });
  list.push({ rider: true, d: RIDER_Y - rc });
  list.sort((a, b) => a.d - b.d);
  const drawEntry = e => {
    if (e.rider) return drawRider();
    if (e.rail) {
      const [k, ry] = e.rail, top = x => [x, ry, roadH(x) + .2];
      line([top(k), top(k + .5), top(k + 1)]);
      for (const x of [k, k + .5]) line([[x, ry, roadH(x)], top(x)]);
      return;
    }
    drawObj(e.o, e.g);
  };
  bx.save(); bx.translate(3, 3); SH = true; list.forEach(e => e.rail || drawEntry(e)); SH = false; bx.restore();
  list.forEach(drawEntry);
  drawLinks(list);

  if (objCache.size > 8000) for (const [k, v] of objCache) if (v.i < rc - 40 || v.i > rc + 400) objCache.delete(k);

  // riso pass: snap to inks, misregister the colour plate by a pixel, add paper grain, reprint in today's palette
  const OUT = PALETTES[part === 'dawn' ? 'dusk' : part], night = part === 'night';
  const src = bx.getImageData(0, 0, BW, BH).data, o = out.data;
  for (let p = 0, q = 0; p < idx.length; p++, q += 4) idx[p] = LUT[(src[q] >> 3) << 10 | (src[q + 1] >> 3) << 5 | (src[q + 2] >> 3)];
  for (let y = 0, p = 0; y < BH; y++) for (let x = 0; x < BW; x++, p++) {
    let k = idx[p];
    if (k !== INK && k !== LAMP && x > 0) { const n = idx[p - 1]; k = n === INK ? (k === PAPER ? PAPER : k) : n === LAMP ? k : n; }
    const gr = grain[p];
    if (k !== PAPER && k !== LAMP && gr < .035) k = PAPER;
    else if (k === PAPER && gr > .996) k = night ? LAMP : GRID;        // speckle by day, stars by night
    const c = OUT[k], q = p * 4;
    o[q] = c[0]; o[q + 1] = c[1]; o[q + 2] = c[2]; o[q + 3] = 255;
  }
  vctx.putImageData(out, 0, 0);
}

let lastT = performance.now();
function frame(t) {
  const dt = Math.min(.1, (t - lastT) / 1000); lastT = t; T += dt;
  const live = Date.now() - S.lastData < 3000;
  const rolling = S.ride && !S.paused && live;
  const v = rolling ? S.speed / 3.6 : 0;
  if (v > 0) {
    const before = elev(camX);
    camX += v / TILE_M * dt;
    R.ascent += Math.max(0, elev(camX) - before) * TILE_M / EXAG;
  }
  crank += (rolling ? S.cadence : 0) / 60 * Math.PI * 2 * dt;
  wheel += v * dt * 1.4;
  if (EX.on && !EX.paused) {
    const ev = EX.kmh / 3.6;
    EX.x += ev / TILE_M * dt;
    crank += 1.5 * Math.PI * 2 * dt;
    wheel += Math.min(ev, 15) * dt * 1.4;
  }
  if (BW && screen === 'ride') drawWorld();
  requestAnimationFrame(frame);
}

// =====================================================================
//  RIDES — start / end, autosaved draft, log saved to the account or this browser
// =====================================================================
// store: 'cloud' when signed in, 'local' for guests (everything stays in this browser)
let store = 'local', rides = [], draftTick = 0;
let screen = '';   // 'home' | 'ride', set by applyScreen()

// ---------- account (Supabase) ----------
// Set NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY (.env.local, or the Vercel project settings).
// Without them PixelPedal runs as a guest only.
const SUPA_URL = process.env.NEXT_PUBLIC_SUPABASE_URL, SUPA_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const cloudOn = !!(SUPA_URL && SUPA_KEY);
let sb = null, user = null;

async function initAuth() {
  if (!cloudOn) return false;
  try {
    sb = createClient(SUPA_URL, SUPA_KEY);
    const { data } = await sb.auth.getSession();
    user = data.session?.user || null;
  } catch {
    toast('Could not reach your account: rides are saved in this browser for now');
    return false;
  }
  $('btnAccount').hidden = false;
  if (user) return signedInUI(), true;
  if (localStorage.pedalOffline === '1') return false;
  return showAuth();
}

function signedInUI() {
  $('acctEmail').hidden = false; $('acctEmail').textContent = user.email; $('acctEmail').title = user.email;
  $('btnAccount').textContent = 'Sign out';
}

// Shows the sign-in card; resolves true once signed in, false if the rider goes on without an account.
function showAuth() {
  let signUp = false;
  const form = $('authForm'), msg = (t, err) => { $('authMsg').textContent = t; $('authMsg').className = 'authmsg' + (err ? ' err' : ''); };
  const mode = () => {
    $('authSubmit').textContent = signUp ? 'Create account' : 'Sign in';
    $('authSwitch').textContent = signUp ? 'Have an account? Sign in' : 'No account yet? Create one';
    $('authPass').autocomplete = signUp ? 'new-password' : 'current-password';
    msg('');
  };
  mode(); $('auth').hidden = false; $('authEmail').focus();
  return new Promise(done => {
    $('authSwitch').onclick = () => { signUp = !signUp; mode(); };
    $('authOffline').onclick = () => { localStorage.pedalOffline = '1'; $('auth').hidden = true; done(false); };
    form.onsubmit = async e => {
      e.preventDefault();
      const email = $('authEmail').value.trim(), password = $('authPass').value;
      $('authSubmit').disabled = true; msg(signUp ? 'Creating your account…' : 'Signing in…');
      const { data, error } = signUp
        ? await sb.auth.signUp({ email, password, options: { emailRedirectTo: location.origin + location.pathname } })
        : await sb.auth.signInWithPassword({ email, password });
      $('authSubmit').disabled = false;
      if (error) return msg(error.message, true);
      if (!data.session) { signUp = false; mode(); return msg('Check your email and click the link to confirm your account, then sign in.'); }
      user = data.session.user;
      localStorage.removeItem('pedalOffline');
      $('auth').hidden = true; $('authPass').value = '';
      signedInUI(); done(true);
    };
  });
}

$('btnAccount').onclick = async () => {
  if (S.ride) return toast('End your ride first');
  if (user) { await sb.auth.signOut(); location.reload(); }
  else { localStorage.removeItem('pedalOffline'); location.reload(); }
};

// Supabase returns at most 1000 rows a request: page through the ride log.
async function cloudRides() {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('rides').select('summary').order('started_at').range(from, from + 999);
    if (error) throw error;
    out.push(...data.map(r => r.summary));
    if (data.length < 1000) return out;
  }
}

const cacheKey = () => 'pedalCloud_' + user.id;
const pendKey = () => 'pedalPending_' + user.id;

async function loadCloud() {
  store = 'cloud';
  try {
    const [w, p, list] = await Promise.all([
      sb.from('world_state').select('position').maybeSingle(),
      sb.from('profiles').select('ftp').maybeSingle(),
      cloudRides(),
    ]);
    if (w.error) throw w.error;
    if (p.error) throw p.error;
    camX = +w.data?.position || 0;
    rides = list;
    if (p.data?.ftp) { S.ftp = p.data.ftp; localStorage.pedalFtp = S.ftp; $('inFtp').value = S.ftp; }
    else sb.from('profiles').upsert({ user_id: user.id, ftp: clamp(Math.round(S.ftp), 50, 600) }).then(() => {});   // first sign-in: keep this computer's FTP
    $('storeStatus').textContent = 'Saving to account';
  } catch {
    // offline: carry on from the last copy, so a new ride never resets the world to 0
    const c = JSON.parse(localStorage[cacheKey()] || 'null');
    camX = +c?.camX || 0; rides = c?.rides || [];
    $('storeStatus').textContent = 'Account · offline';
    toast('Could not load your account: showing the last copy in this browser');
  }
  pendingRides().forEach(x => { if (!rides.some(r => r.id === x.ride.id)) rides.push(x.ride); });
  cacheCloud();
}
function cacheCloud() { try { localStorage[cacheKey()] = JSON.stringify({ camX, rides }); } catch {} }

async function cloudSave(ride, samples, world) {
  const { error } = await sb.rpc('save_ride', { ride, samples, world });
  return !error;
}

// rides that could not reach the account yet: kept in this browser and sent again later
const pendingRides = () => { try { return JSON.parse(localStorage[pendKey()] || '[]'); } catch { return []; } };
function queuePending(item) {
  const q = pendingRides().filter(x => x.ride.id !== item.ride.id);
  try { localStorage[pendKey()] = JSON.stringify([...q, item]); return true; } catch {}
  try { localStorage[pendKey()] = JSON.stringify([...q, { ...item, samples: [] }]); } catch {}   // too big: keep the summary at least
  return false;
}
let flushing = false;
async function flushPending() {
  if (store !== 'cloud' || flushing) return;
  const q = pendingRides(); if (!q.length) return;
  flushing = true;
  const left = [];
  for (const x of q) if (!(await cloudSave(x.ride, x.samples, x.world))) left.push(x);
  flushing = false;
  try { localStorage[pendKey()] = JSON.stringify(left); } catch {}
  if (left.length < q.length) { toast(`${q.length - left.length} ride(s) synced to your account`); $('storeStatus').textContent = 'Saving to account'; }
}
addEventListener('online', flushPending);

// ---------- import rides saved before signing in ----------
function importable() {
  if (store !== 'cloud') return [];
  const have = new Set(rides.map(r => r.id)), out = [];
  let local = []; try { local = JSON.parse(localStorage.pedalRides || '[]'); } catch {}
  for (const r of local) if (!have.has(r.id)) { have.add(r.id); out.push(r); }
  return out;
}
function renderImport() {
  const n = importable().length, b = $('btnImport');
  b.hidden = !n; b.disabled = false;
  b.textContent = `Import ${n} ride${n === 1 ? '' : 's'} saved in this browser`;
}
$('btnImport').onclick = async () => {
  const list = importable(); if (!list.length) return;
  const b = $('btnImport'); b.disabled = true;
  let done = 0;
  for (const ride of list) {
    b.textContent = `Importing ${done + 1} of ${list.length}…`;
    let samples = [];
    try { samples = (await idb.get('ride:' + ride.id)) || []; } catch {}
    if (!(await cloudSave(ride, samples, null))) break;
    rides.push(ride); done++;
  }
  rides.sort((a, b) => a.start < b.start ? -1 : 1);
  // a new account starts at km 0: carry on from where the local world was, if that is further
  const localPos = +localStorage.pedalWorld || 0;
  if (!S.ride && localPos > camX) {
    const { error } = await sb.from('world_state').upsert({ user_id: user.id, position: localPos, total_km: +(localPos * TILE_M / 1000).toFixed(3), updated_at: new Date().toISOString() });
    if (!error) camX = localPos;
  }
  cacheCloud(); renderRides(); renderImport(); render();
  toast(done === list.length ? `Imported ${done} ride${done === 1 ? '' : 's'}` : `Imported ${done} of ${list.length}: try again to send the rest`);
};

async function loadState() {
  if (await initAuth()) await loadCloud();
  else {
    store = 'local';
    camX = +localStorage.pedalWorld || 0;
    try { rides = JSON.parse(localStorage.pedalRides || '[]'); } catch { rides = []; }
    $('storeStatus').textContent = cloudOn ? 'This browser · not signed in' : 'This browser';
  }
  await loadPlans();
  await loadStrava();
  restoreDraft();
  renderRides(); updateRideUI(); syncWorkout(); renderImport();
  flushPending();
  stravaReturn();
}

// back from Strava's Connect page: /?strava=connected|cancelled|error&msg=…
function stravaReturn() {
  const q = new URLSearchParams(location.search), r = q.get('strava');
  if (!r) return;
  history.replaceState(null, '', location.pathname);
  toast(r === 'connected' ? `Connected to Strava${q.get('msg') ? ' as ' + q.get('msg') : ''}`
    : r === 'cancelled' ? 'Strava was not connected' : 'Strava: ' + (q.get('msg') || 'not connected'));
}

function saveDraft() {
  if (!S.ride) return;
  const wo = W.plan ? { file: W.plan.file, idx: W.idx, stepT: W.stepT, stepD: W.stepD, elapsed: W.elapsed, done: W.done, intensity: W.intensity } : null;
  try { localStorage.pedalDraft = JSON.stringify({ ride: S.ride, R, camX, wo }); } catch {}
}
function restoreDraft() {
  let d; try { d = JSON.parse(localStorage.pedalDraft || 'null'); } catch {}
  if (!d?.ride) return;
  S.ride = d.ride; Object.assign(R, freshR(), d.R); camX = d.camX; S.paused = true;
  const plan = d.wo && W.plans.find(p => p.file === d.wo.file && !p.error);
  if (plan) { W.plan = W.preview = plan; $('planSelect').value = plan.file; const { file, ...rest } = d.wo; Object.assign(W, rest); }
  toast('Unfinished ride restored: press Back to your ride, then Resume, or End to save it');
}

const stamp = d => { const z = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`; };

function startRide() {
  if (EX.on) toggleExplore(false);
  Object.assign(R, freshR());
  S.ride = { id: stamp(new Date()), start: new Date().toISOString(), worldStartKm: +worldKm().toFixed(3) };
  S.paused = false;
  resetWorkout();
  if (!(Date.now() - S.lastData < 3000)) toast('Ride started: waiting for trainer data');
  saveDraft(); updateRideUI(); syncWorkout(); render();
}

let endArmed = false;
async function endRide() {
  if (!endArmed) {
    endArmed = true; $('btnRide').textContent = 'Sure? End';
    setTimeout(() => { endArmed = false; updateRideUI(); }, 2500);
    return;
  }
  endArmed = false;
  if (R.elapsed < 1) {
    S.ride = null; localStorage.removeItem('pedalDraft'); updateRideUI(); showScreen('home');
    return toast('Nothing recorded: ride discarded');
  }
  const ride = {
    id: S.ride.id, start: S.ride.start, end: new Date().toISOString(),
    movingTimeS: R.elapsed, distanceKm: +R.distance.toFixed(3), ascentM: Math.round(R.ascent),
    avgPower: Math.round(R.sumP / R.n), normalizedPower: R.npN ? Math.round((R.np4 / R.npN) ** .25) : null, maxPower: R.max,
    workKJ: Math.round(R.sumP / 1000), avgCadence: Math.round(R.sumCad / R.n),
    avgHr: R.nHR ? Math.round(R.sumHR / R.nHR) : null, maxHr: R.maxHR || null,
    ftp: S.ftp, worldStartKm: S.ride.worldStartKm, worldEndKm: +worldKm().toFixed(3),
    plan: W.plan ? { name: W.plan.name, file: W.plan.file, completed: W.done, stepsDone: Math.min(W.idx, W.plan.steps.length), steps: W.plan.steps.length, intensity: W.intensity } : null,
    demo: !!R.demo,
  };
  const world = { position: camX, totalKm: +worldKm().toFixed(3), updated: ride.end };
  let saved = false, msg;
  if (store === 'cloud') {
    saved = await cloudSave(ride, R.all, world);
    if (!saved) {
      const full = queuePending({ ride, samples: R.all, world });
      $('storeStatus').textContent = 'Account · offline';
      msg = full ? 'Ride kept in this browser: it is sent to your account when you are back online'
                 : 'Ride summary kept in this browser (too big for the per-second data): it syncs when you are back online';
    }
  } else {
    localStorage.pedalWorld = camX;
    try {
      const local = JSON.parse(localStorage.pedalRides || '[]'); local.push(ride);
      localStorage.pedalRides = JSON.stringify(local);
      saved = true;
    } catch { msg = 'Could not save the ride: this browser storage is full'; }
    try { await idb.set('ride:' + ride.id, R.all); } catch {}           // per-second data, for a later import
  }
  rides.push(ride);
  if (store === 'cloud') cacheCloud();
  S.ride = null; S.paused = false;
  localStorage.removeItem('pedalDraft');
  Object.assign(R, freshR());
  resetWorkout();
  updateRideUI(); renderRides(); syncWorkout(); render();
  showScreen('home');
  toast(saved ? `Ride saved: ${ride.distanceKm.toFixed(2)} km, ${fmtTime(ride.movingTimeS)}` : msg);
  if (saved && SV.connected && SV.auto && !ride.demo) setTimeout(() => uploadRide(ride.id), 1500);
  openCard(ride.id);
}

// =====================================================================
//  STRAVA — OAuth and uploads go through PixelPedal's server routes (app/api/strava), signed in only
// =====================================================================
let SV = { configured: false, connected: false, auto: false, athlete: null };
const uploading = new Set();

async function stravaCall(path, body) {
  const { data } = await sb.auth.getSession();
  const auth = { Authorization: 'Bearer ' + (data.session?.access_token || '') };
  const res = await fetch(path, body === undefined ? { cache: 'no-store', headers: auth }
    : { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const out = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || out.ok === false) throw new Error(out.error || `HTTP ${res.status}`);
  return out;
}

async function loadStrava() {
  if (store !== 'cloud') { SV.configured = cloudOn; return renderStrava(); }
  try { Object.assign(SV, await stravaCall('/api/strava')); } catch { SV.configured = false; }
  renderStrava();
}

function renderStrava() {
  $('svPanel').hidden = !SV.configured;                        // this deployment has no Strava app set up
  const view = store !== 'cloud' ? 'svSignin' : SV.connected ? 'svOn' : 'svConnect';
  for (const id of ['svSignin', 'svConnect', 'svOn']) $(id).hidden = id !== view;
  $('svStatus').textContent = SV.connected ? (SV.athlete?.name || 'Connected') : 'Not connected';
  $('svAuto').classList.toggle('on', SV.auto);
  renderRides();
}

async function uploadRide(id) {
  if (uploading.has(id)) return;
  uploading.add(id); renderRides();
  try {
    // the server reads the ride from the account and saves the Strava link on it
    if (pendingRides().some(x => x.ride.id === id)) throw new Error('this ride is not in your account yet: it uploads once it has synced');
    const { ride } = await stravaCall('/api/strava/upload', { id, tz: Intl.DateTimeFormat().resolvedOptions().timeZone });
    const i = rides.findIndex(r => r.id === id);
    if (i >= 0) rides[i] = { ...rides[i], strava: ride.strava };
    cacheCloud();
    toast(ride.strava?.duplicate ? 'Already on Strava: linked to the existing activity' : 'Uploaded to Strava');
  } catch (e) {
    toast('Strava upload failed: ' + e.message);
  }
  uploading.delete(id); renderRides(); cardActions();
}

// =====================================================================
//  RIDE CARD — a shareable PNG: the world where the ride ended + stats
// =====================================================================
const CARD_W = 1080, CARD_H = 1350, SCENE_W = 333, SCENE_H = 248, SCENE_S = 3;
const SANS = '-apple-system,BlinkMacSystemFont,"Inter","Segoe UI",sans-serif', MONO = 'ui-monospace,"SF Mono",Menlo,monospace';
let cardRide = null, cardBlob = null;

// render the world at x into a fixed-size buffer, then put the live view back as it was
function snapshotWorld(x) {
  const ex = { ...EX };
  BW = SCENE_W; BH = SCENE_H; buf.width = view.width = BW; buf.height = view.height = BH;
  const Tn = Math.floor(Math.min((BW - 24) / (TW / 2), (BH - 90) / (TH / 2)));
  L = clamp(Math.round(Tn * .24), 3, 9); B = Math.max(2, Math.round(Tn * .14)); F = Math.max(4, Tn - B - 2 * L);
  grain = new Float32Array(BW * BH).map(Math.random); idx = new Uint8Array(BW * BH); out = vctx.createImageData(BW, BH);
  Object.assign(EX, { on: true, x, part: 'auto' });
  const shot = document.createElement('canvas'); shot.width = BW; shot.height = BH;
  let part;
  try {
    part = dayPart(); drawWorld();
    shot.getContext('2d').drawImage(view, 0, 0);
  } finally {
    Object.assign(EX, ex); currentPart = '';
    resizeWorld(); drawWorld();
  }
  return { shot, part, biome: BIOMES[biomeAt(x, 0)].name };
}

function cardBox(g, x, y, w, h, fill, shadow = 8) {
  g.fillStyle = HEX[INK]; g.fillRect(x + shadow, y + shadow, w, h);
  g.fillStyle = fill; g.fillRect(x, y, w, h);
  g.lineWidth = 4; g.strokeStyle = HEX[INK]; g.strokeRect(x + 2, y + 2, w - 4, h - 4);
}
function cardLabel(g, text, x, y, color = '#6f6a63', align = 'left') {
  g.font = `700 20px ${MONO}`; g.fillStyle = color; g.textAlign = align; g.textBaseline = 'alphabetic';
  g.letterSpacing = '3px'; g.fillText(text.toUpperCase(), x, y); g.letterSpacing = '0px';
}

function drawCard(ride, samples) {
  const c = document.createElement('canvas'); c.width = CARD_W; c.height = CARD_H;
  const g = c.getContext('2d'), M = 40;
  g.fillStyle = HEX[PAPER]; g.fillRect(0, 0, CARD_W, CARD_H);
  g.fillStyle = '#1f1d2414';                                   // the app's dot screen
  for (let y = 0; y < CARD_H; y += 14) for (let x = (y / 14 % 2) * 7; x < CARD_W; x += 14) g.fillRect(x, y, 2, 2);

  // header: brand + date
  g.fillStyle = HEX[INK]; g.fillRect(M + 4, 50, 24, 24); g.fillStyle = HEX[PINK]; g.fillRect(M, 46, 24, 24);
  g.lineWidth = 4; g.strokeStyle = HEX[INK]; g.strokeRect(M, 46, 24, 24);
  g.font = `900 30px ${SANS}`; g.fillStyle = HEX[INK]; g.textAlign = 'left'; g.textBaseline = 'middle';
  g.letterSpacing = '8px'; g.fillText('PIXELPEDAL', M + 42, 59); g.letterSpacing = '0px';
  const d = new Date(ride.start);
  cardLabel(g, d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }), CARD_W - M, 67, '#6f6a63', 'right');

  // title
  const title = ride.plan ? ride.plan.name : (h => h < 5 || h >= 22 ? 'Night ride' : h < 12 ? 'Morning ride' : h < 17 ? 'Afternoon ride' : 'Evening ride')(d.getHours());
  g.font = `900 64px ${SANS}`; g.fillStyle = HEX[INK]; g.textBaseline = 'alphabetic'; g.textAlign = 'left';
  let t = title; while (g.measureText(t).width > CARD_W - 2 * M && t.length > 4) t = t.slice(0, -2);
  g.fillText(t === title ? t : t + '…', M, 160);
  if (ride.plan) cardLabel(g, ride.plan.completed ? 'Plan completed ✓' : `Plan · ${ride.plan.stepsDone}/${ride.plan.steps} steps`, M, 196);

  // the world where the ride ended
  const sx = M, sy = 220, sw = SCENE_W * SCENE_S, sh = SCENE_H * SCENE_S;
  const { shot, part, biome } = snapshotWorld((+ride.worldEndKm || 0) * 1000 / TILE_M);
  cardBox(g, sx - 4, sy - 4, sw + 8, sh + 8, `rgb(${PALETTES[part === 'dawn' ? 'dusk' : part][PAPER]})`, 10);
  g.imageSmoothingEnabled = false; g.drawImage(shot, sx, sy, sw, sh);
  const tag = (x, y, top, big, align) => {
    g.font = `900 34px ${SANS}`; const w = Math.max(g.measureText(big).width, 120) + 36;
    const bx0 = align === 'right' ? x - w : x;
    cardBox(g, bx0, y, w, 86, '#f7f2e6', 5);
    cardLabel(g, top, bx0 + 18, y + 32);
    g.font = `900 34px ${SANS}`; g.fillStyle = HEX[INK]; g.textAlign = 'left'; g.fillText(big, bx0 + 18, y + 70);
  };
  tag(sx + 20, sy + sh - 106, 'World', `${(+ride.worldEndKm).toFixed(1)} km`);
  tag(sx + sw - 20, sy + sh - 106, part, biome, 'right');

  // stats: one row of 3 (no power, FTP or heart rate on the card)
  const stats = [
    ['Distance', (+ride.distanceKm).toFixed(1), 'km'], ['Time', fmtTime(ride.movingTimeS), ''], ['Climb', ride.ascentM, 'm'],
  ];
  const gw = 18, cw = (CARD_W - 2 * M - (stats.length - 1) * gw - 8) / stats.length, ch = 96, gy = sy + sh + 34;
  stats.forEach(([lab, v, u], i) => {
    const x = M + i * (cw + gw), y = gy;
    cardBox(g, x, y, cw, ch, '#f7f2e6', 5);
    cardLabel(g, lab, x + 18, y + 32);
    g.font = `850 40px ${SANS}`; g.fillStyle = HEX[INK]; g.textAlign = 'left';
    g.fillText(String(v), x + 18, y + 78);
    if (u) { const vw = g.measureText(String(v)).width; g.font = `700 20px ${SANS}`; g.fillStyle = '#6f6a63'; g.fillText(u, x + 24 + vw, y + 78); }
  });

  // power profile, coloured by intensity
  const py = gy + ch + gw + 6, ph = CARD_H - py - 40, pw = CARD_W - 2 * M - 8;
  cardBox(g, M, py, pw, ph, '#f7f2e6', 5);
  const ftp = ride.ftp || 200;                                 // only colours the bars; never printed
  cardLabel(g, 'Power', M + 18, py + 30);
  if (samples.length > 1) {
    const n = Math.min(160, samples.length), bw = (pw - 36) / n, x0 = M + 18, base = py + ph - 16, top = py + 44;
    const bins = Array.from({ length: n }, (_, k) => {
      const a = Math.floor(k * samples.length / n), b = Math.max(a + 1, Math.floor((k + 1) * samples.length / n));
      let s = 0; for (let i = a; i < b; i++) s += samples[i].p || 0; return s / (b - a);
    });
    const max = Math.max(ftp * 1.25, ...bins) * 1.05;
    bins.forEach((p, k) => {
      const r = p / ftp, hgt = (p / max) * (base - top);
      g.fillStyle = HEX[r < .75 ? SAGE : r < 1.05 ? BLUE : PINK];
      g.fillRect(x0 + k * bw, base - hgt, Math.max(1, bw - 1), hgt);
    });
    g.fillStyle = HEX[INK]; g.fillRect(x0, base, n * bw, 3);
  } else {
    g.font = `600 22px ${SANS}`; g.fillStyle = '#6f6a63'; g.fillText('No per-second data for this ride', M + 18, py + ph / 2 + 10);
  }
  return c;
}

// a ride's per-second data, wherever it is kept
async function rideSamples(id) {
  try {
    if (store === 'cloud') {
      const queued = pendingRides().find(x => x.ride.id === id);
      if (queued?.samples?.length) return queued.samples;
      const { data, error } = await sb.from('ride_samples').select('samples').eq('ride_id', id).maybeSingle();
      return error ? [] : data?.samples || [];
    }
    return (await idb.get('ride:' + id)) || [];
  } catch {}
  return [];
}

async function openCard(id) {
  const ride = rides.find(r => r.id === id); if (!ride) return;
  const samples = await rideSamples(id);
  const c = drawCard(ride, samples);
  cardRide = ride.id;
  cardBlob = await new Promise(res => c.toBlob(res, 'image/png'));
  const img = $('cardImg'); if (img.src) URL.revokeObjectURL(img.src);
  img.src = URL.createObjectURL(cardBlob);
  cardActions();
  $('cardModal').hidden = false;
}

function cardActions() {
  if (!cardRide) return;
  const ride = rides.find(r => r.id === cardRide), act = ride?.strava?.activityId;
  $('cardStrava').hidden = !act;
  $('cardHint').textContent = act
    ? 'Strava only lets partner apps attach photos, so add it yourself: open the activity, then drag the image onto it or use Add photos in the editor.'
    : uploading.has(cardRide) ? 'Uploading the ride to Strava…'
    : 'Download it to share, or add it to the ride on Strava once it is uploaded.';
}

const closeCard = () => { $('cardModal').hidden = true; cardRide = null; };
$('cardClose').onclick = closeCard;
$('cardModal').onclick = e => { if (e.target === $('cardModal')) closeCard(); };
$('cardSave').onclick = () => {
  if (!cardBlob) return;
  const a = document.createElement('a'); a.href = $('cardImg').src; a.download = `pixelpedal-${cardRide}.png`; a.click();
};
$('cardCopy').onclick = async () => {
  try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': cardBlob })]); toast('Image copied'); }
  catch { toast('Could not copy: use Download instead'); }
};
$('cardStrava').onclick = () => {
  const ride = rides.find(r => r.id === cardRide);
  if (ride?.strava?.activityId) window.open(`https://www.strava.com/activities/${ride.strava.activityId}/edit`, '_blank', 'noopener');
};

function stravaBits(r) {
  if (r.strava?.activityId) {
    const a = document.createElement('a'); a.className = 'sv'; a.target = '_blank'; a.rel = 'noopener';
    a.href = `https://www.strava.com/activities/${r.strava.activityId}`; a.textContent = 'View on Strava ↗';
    return a;
  }
  if (!SV.connected || r.demo || store !== 'cloud') return null;
  const b = document.createElement('button'); b.className = 'mini sv';
  b.disabled = uploading.has(r.id); b.textContent = b.disabled ? 'Uploading…' : 'Upload to Strava';
  b.onclick = () => uploadRide(r.id);
  return b;
}

function updateRideUI() {
  const on = !!S.ride;
  $('btnRide').textContent = on ? 'End ride' : 'Start ride';
  $('btnRide').className = on ? 'end' : 'go';
  $('btnPause').disabled = !on;
  $('btnPause').textContent = S.paused ? 'Resume' : 'Pause';
  $('rideStatus').textContent = !on ? 'Not started' : S.paused ? 'Paused'
    : 'Riding since ' + new Date(S.ride.start).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  $('homeRideState').textContent = !on ? 'Ready' : S.paused ? 'Ride paused' : 'Riding';
  $('btnGoRide').textContent = on ? 'Back to your ride →' : 'Start riding →';
  $('rideFtp').textContent = S.ftp + ' W';
  $('btnHome').hidden = on;                 // during a ride you stay here: the ride ends on Home
}

function renderRides() {
  $('vWorldKm').textContent = worldKm().toFixed(1) + ' km';
  $('vRideCount').textContent = rides.length;
  const list = $('rideList'); list.innerHTML = '';
  if (!rides.length) { list.innerHTML = '<li><span class="empty">No rides yet</span></li>'; return; }
  rides.slice(-8).reverse().forEach(r => {
    const li = document.createElement('li'), d = new Date(r.start);
    const a = document.createElement('b'); a.textContent = d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' · ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const b = document.createElement('b'); b.textContent = (+r.distanceKm).toFixed(1) + ' km';
    const c = document.createElement('span'); c.textContent = `${fmtTime(r.movingTimeS)} · ${r.avgPower} W avg${r.ascentM ? ` · ${r.ascentM} m up` : ''}${r.plan ? ` · ${r.plan.name}${r.plan.completed ? ' ✓' : ''}` : ''}${r.demo ? ' · demo' : ''}`;
    const e = document.createElement('span'); e.textContent = `world ${(+r.worldEndKm).toFixed(1)} km`;
    li.append(a, b, c, e);
    const acts = document.createElement('div'); acts.className = 'acts';
    const cb = document.createElement('button'); cb.className = 'mini'; cb.textContent = 'Ride card';
    cb.onclick = () => openCard(r.id);
    acts.append(cb);
    const sv = stravaBits(r); if (sv) acts.append(sv);
    li.append(acts);
    list.append(li);
  });
}

// ---------- ride loop (1 Hz) ----------
setInterval(() => {
  const live = Date.now() - S.lastData < 3000;
  if (!live) { S.power = 0; S.cadence = 0; S.speed = 0; }
  if (Date.now() - S.lastHR > 5000 && Date.now() - S.lastData > 5000) S.hr = 0;

  if (S.mode === 'route') {
    const g = Math.round(roadGrade(camX) * 10) / 10;
    if (g !== S.grade) { S.grade = g; renderTarget(); sendNow(); }
  }

  p3.push(S.power); if (p3.length > 3) p3.shift();
  const moving = live && (S.power > 0 || S.cadence > 0);
  if (S.ride) woTick(moving);

  if (S.ride && !S.paused && moving) {
    const p = S.power;
    if (demo) R.demo = true;
    R.elapsed++; R.distance += S.speed / 3600; R.sumP += p; R.n++; R.max = Math.max(R.max, p); R.sumCad += S.cadence;
    if (S.hr) { R.sumHR += S.hr; R.nHR++; R.maxHR = Math.max(R.maxHR, S.hr); }
    R.roll.push(p); if (R.roll.length > 30) R.roll.shift();
    if (R.roll.length === 30) { R.np4 += (R.roll.reduce((a, b) => a + b) / 30) ** 4; R.npN++; }
    const tgt = woActive() ? W.target : S.mode === 'erg' ? S.target : null;
    R.chart.push({ p, t: tgt });
    if (R.chart.length > 600) R.chart.shift();
    R.all.push({ t: R.elapsed, p, target: tgt, cad: Math.round(S.cadence), hr: S.hr || null, kmh: +S.speed.toFixed(2),
      grade: +roadGrade(camX).toFixed(1), km: +R.distance.toFixed(4), worldKm: +worldKm().toFixed(4) });
  }
  if (S.ride && ++draftTick % 15 === 0) saveDraft();
  render();
}, 1000);

// ---------- UI ----------
function fmtTime(s) {
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`;
}

const PART_NAMES = { day: 'Day', dusk: 'Dusk', night: 'Night', dawn: 'Dawn' };
function render() {
  const p = Math.round(p3.reduce((a, b) => a + b, 0) / (p3.length || 1));
  const z = zoneOf(p);
  $('vPower').textContent = p;
  $('vZone').textContent = z[1];
  document.documentElement.style.setProperty('--zone', z[2]);
  $('vCad').textContent = Math.round(S.cadence);
  $('vHR').textContent = S.hr || '--';
  $('vSpeed').textContent = S.speed.toFixed(1);
  $('vTime').textContent = fmtTime(R.elapsed);
  $('vTime').classList.toggle('paused', S.paused);
  $('vDist').textContent = R.distance.toFixed(2);
  $('vAsc').textContent = Math.round(R.ascent);
  $('vKJ').textContent = Math.round(R.sumP / 1000);
  $('vAvg').textContent = R.n ? Math.round(R.sumP / R.n) : 0;
  $('vNP').textContent = R.npN ? Math.round((R.np4 / R.npN) ** .25) : 0;
  $('vAvgHR').textContent = R.nHR ? Math.round(R.sumHR / R.nHR) : '--';
  const g = roadGrade(camX);
  $('vGrade').textContent = (g > 0 ? '+' : '') + g.toFixed(1) + '%';
  $('vClimb').textContent = climbInfo(camX) || 'Road';
  $('vBiome').textContent = BIOMES[biomeAt(viewX(), 0)].name;
  if (EX.on) $('exPos').textContent = (EX.x * TILE_M / 1000).toFixed(1) + ' km';
  $('vDayPart').textContent = PART_NAMES[dayPart()];
  $('hdrWorld').textContent = worldKm().toFixed(2);
  $('vWorldKm').textContent = worldKm().toFixed(1) + ' km';
  drawChart();
  drawProfile();
  renderWorkout();
}

function renderTarget() {
  const route = S.mode === 'route', erg = S.mode === 'erg', wo = woActive();
  $('ergSwitch').classList.toggle('on', S.erg);
  $('offTabs').style.display = S.erg ? 'none' : '';
  if (erg) {
    const w = ergWatts();
    $('vTarget').innerHTML = `${w}<small>W</small>`;
    $('vTargetSub').textContent = wo ? `Plan target · ${Math.round(W.intensity * 100)}% intensity` : `${Math.round(w / S.ftp * 100)}% FTP · ${zoneOf(w)[1]}`;
  } else {
    $('vTarget').innerHTML = `${S.grade.toFixed(1)}<small>%</small>`;
    $('vTargetSub').textContent = route ? 'Resistance follows the road' : S.grade > 0 ? 'Climbing' : S.grade < 0 ? 'Descending' : 'Flat road';
  }
  $('steps').style.display = $('hint').style.display = route ? 'none' : '';
  $('presets').style.display = route || (erg && wo) ? 'none' : '';
  $('profileWrap').style.display = route ? 'block' : 'none';
  $('gradeTag').style.display = erg ? 'none' : '';
  if (!route) {
    // in a plan, ERG buttons nudge the plan's intensity in % instead of watts
    const steps = erg ? (wo ? [-5, -1, 1, 5] : [-25, -5, 5, 25]) : [-1, -.5, .5, 1];
    const unit = erg && !wo ? '' : '%';
    $('steps').innerHTML = steps.map(s => `<button data-step="${s}">${s > 0 ? '+' : '−'}${Math.abs(s)}${unit}</button>`).join('');
    const presets = S.mode === 'erg'
      ? [[.55, 'Z1'], [.7, 'Z2'], [.88, 'Z3'], [1, 'FTP']].map(([f, l]) => [Math.round(S.ftp * f / 5) * 5, l])
      : [[0, 'Flat'], [3, '3%'], [6, '6%'], [10, '10%']];
    $('presets').innerHTML = presets.map(([v, l]) => `<button data-set="${v}">${l}</button>`).join('');
  }
  $('tabSim').classList.toggle('active', !S.erg && S.offMode === 'sim');
  $('tabRoute').classList.toggle('active', !S.erg && S.offMode === 'route');
}

function adjust(delta, absolute) {
  if (S.mode === 'route') return;
  if (S.mode === 'erg') {
    if (woActive()) { W.intensity = clamp(Math.round((W.intensity + delta / 100) * 100) / 100, .5, 1.5); syncWorkout(); return; }
    S.target = clamp(absolute ?? S.target + delta, 0, 1500);
    localStorage.pedalTarget = S.target;
  } else {
    S.grade = clamp(Math.round((absolute ?? S.grade + delta) * 10) / 10, -10, 20);
  }
  renderTarget(); scheduleSend();
}

function fitCanvas(c) {
  const dpr = devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight;
  if (c.width !== w * dpr || c.height !== h * dpr) { c.width = w * dpr; c.height = h * dpr; }
  const g = c.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  return [g, w, h];
}

function drawChart() {
  const [g, w, h] = fitCanvas($('chart'));
  const top = Math.max(S.ftp * 1.4, ...R.chart.map(s => Math.max(s.p, s.t || 0))) * 1.05;
  const y = v => h - (v / top) * h;
  g.strokeStyle = '#1f1d2455'; g.setLineDash([3, 5]); g.beginPath(); g.moveTo(0, y(S.ftp)); g.lineTo(w, y(S.ftp)); g.stroke(); g.setLineDash([]);
  g.fillStyle = '#6f6a63'; g.font = '700 10px ui-monospace,Menlo,monospace'; g.fillText('FTP', 4, y(S.ftp) - 4);
  const bw = w / 600, x0 = w - R.chart.length * bw;
  R.chart.forEach((s, i) => { g.fillStyle = zoneOf(s.p)[2]; g.fillRect(x0 + i * bw, y(s.p), Math.max(bw - .3, .6), h - y(s.p)); });
  g.strokeStyle = '#1f1d24'; g.lineWidth = 2; g.beginPath(); let on = false;
  R.chart.forEach((s, i) => {
    if (s.t == null) { on = false; return; }
    const x = x0 + i * bw;
    on ? g.lineTo(x + bw, y(s.t)) : g.moveTo(x, y(s.t)); on = true;
  });
  g.stroke();
}

function drawProfile() {
  if (S.mode !== 'route') return;
  const [g, w, h] = fitCanvas($('profile'));
  // heights in real metres (the world is drawn EXAG times taller than it rides)
  const N = 160, span = 2000 / TILE_M, hs = [], toM = TILE_M / EXAG, stepM = 2000 / N;
  for (let k = 0; k <= N; k++) hs.push(elev(camX + k / N * span) * toM);
  // fixed scale: the box always shows at least 60 m of height, so small rollers look small
  const mid = (Math.min(...hs) + Math.max(...hs)) / 2, half = Math.max(30, (Math.max(...hs) - Math.min(...hs)) / 2 + 3);
  const lo = mid - half, hi = mid + half;
  const X = k => k / N * w, Y = v => h - 4 - (v - lo) / (hi - lo) * (h - 8);
  g.strokeStyle = '#a4bee4'; g.lineWidth = 1;                       // a gridline every 10 m
  for (let m = Math.ceil(lo / 10) * 10; m < hi; m += 10) { g.beginPath(); g.moveTo(0, Y(m)); g.lineTo(w, Y(m)); g.stroke(); }
  g.beginPath(); g.moveTo(0, h); hs.forEach((v, k) => g.lineTo(X(k), Y(v))); g.lineTo(w, h); g.closePath();
  g.fillStyle = '#d9a3a0'; g.fill();
  g.beginPath(); hs.forEach((v, k) => k ? g.lineTo(X(k), Y(v)) : g.moveTo(X(k), Y(v))); g.strokeStyle = '#1f1d24'; g.lineWidth = 2; g.stroke();
  g.fillStyle = '#1f1d24'; g.fillRect(0, Y(hs[0]) - 4, 8, 8); g.fillStyle = '#efe8d8'; g.fillRect(2, Y(hs[0]) - 2, 4, 4);
  let climb = 0, steep = 0;
  for (let k = 1; k <= N; k++) { const d = hs[k] - hs[k - 1]; climb += Math.max(0, d); steep = Math.max(steep, d / stepM * 100); }
  $('vTargetSub').textContent = 'Resistance follows the road';
  $('profileLabel').textContent = climbInfo(camX) || `Next 2 km · +${Math.round(climb)} m · steepest ${steep.toFixed(1)}%`;
}

function setLabel(which, text, on) {
  $('lbl' + which).textContent = text;
  $('dot' + which).classList.toggle('on', on);
}

let toastTimer;
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 4500);
}

async function keepAwake() { try { await navigator.wakeLock?.request('screen'); } catch {} }

// ---------- events ----------
$('btnTrainer').onclick = connectTrainer;
$('btnHR').onclick = connectHR;
$('btnDemo').onclick = toggleDemo;
$('btnRide').onclick = () => S.ride ? endRide() : startRide();
$('btnPause').onclick = () => { if (!S.ride) return; S.paused = !S.paused; saveDraft(); updateRideUI(); render(); };
$('ergSwitch').onclick = () => setErg(!S.erg);
$('svGo').onclick = async () => {
  if (S.ride && !S.paused) return toast('Pause or end your ride before connecting Strava');
  saveDraft();
  try { location.href = (await stravaCall('/api/strava/connect', {})).url; } catch (e) { toast(e.message); }
};
$('svAuto').onclick = async () => {
  try { Object.assign(SV, (await stravaCall('/api/strava/auto', { auto: !SV.auto })).strava); renderStrava(); }
  catch (e) { toast(e.message); }
};
$('svOff').onclick = async () => {
  try { Object.assign(SV, (await stravaCall('/api/strava/disconnect', {})).strava); renderStrava(); toast('Strava disconnected'); }
  catch (e) { toast(e.message); }
};
$('tabSim').onclick = () => setOffMode('sim');
$('tabRoute').onclick = () => setOffMode('route');
$('planSelect').onchange = e => { W.preview = W.plans.find(p => p.file === e.target.value && !p.error) || null; renderWorkout(); };
$('btnPlanGo').onclick = () => {
  if (W.plan) { W.plan = null; resetWorkout(); syncWorkout(); return; }
  if (!W.preview) return;
  W.plan = W.preview; W.intensity = 1; resetWorkout(); syncWorkout(); saveDraft();
  toast(S.ride ? `Plan started: ${W.plan.name}` : `Plan loaded: it starts when you press Start ride`);
};
$('btnPlanSkip').onclick = () => { woAdvance(); saveDraft(); };
$('btnPlanUnload').onclick = () => { if (!W.plan) return; W.plan = null; resetWorkout(); syncWorkout(); saveDraft(); toast('Plan unloaded'); };
$('btnPlanReload').onclick = () => loadPlans();
$('btnPlanUpload').onclick = () => $('planFile').click();
$('planFile').onchange = async e => {
  const files = [...e.target.files].filter(f => PLAN_RE.test(f.name)); e.target.value = '';
  if (!files.length) return toast('Choose .fit, .zwo, .erg or .mrc files');
  let ok = 0; for (const f of files) if (await addPlan(f.name, f)) ok++;
  if (ok) toast(`${ok} plan${ok === 1 ? '' : 's'} added ${store === 'cloud' ? 'to your account' : 'in this browser'}`);
  loadPlans();
};
$('btnPlanSync').onclick = async () => {
  const list = W.localOnly, b = $('btnPlanSync'); b.disabled = true;
  let ok = 0;
  for (const p of list) {
    b.textContent = `Uploading ${ok + 1} of ${list.length}…`;
    try { if (await addPlan(p.file, await idb.get('plan:' + p.file))) ok++; } catch {}
  }
  toast(ok === list.length ? `Uploaded ${ok} plan${ok === 1 ? '' : 's'}` : `Uploaded ${ok} of ${list.length}: try again for the rest`);
  loadPlans();
};
$('steps').onclick = e => { const s = e.target.closest('[data-step]'); if (s) adjust(+s.dataset.step); };
$('presets').onclick = e => { const s = e.target.closest('[data-set]'); if (s) adjust(0, +s.dataset.set); };
$('inFtp').value = S.ftp;
$('inFtp').onchange = async e => {
  S.ftp = clamp(Math.round(+e.target.value || 200), 50, 600); e.target.value = S.ftp; localStorage.pedalFtp = S.ftp; renderTarget(); render(); updateRideUI();
  if (store === 'cloud') {
    const { error } = await sb.from('profiles').upsert({ user_id: user.id, ftp: S.ftp, updated_at: new Date().toISOString() });
    if (error) toast('FTP saved in this browser only: could not reach your account');
  }
};
// ---------- explore ----------
const exKmh = v => Math.round(10 * 400 ** (v / 100));          // slider is log scale: 10 – 4000 km/h
function toggleExplore(force) {
  const on = force ?? !EX.on;
  if (on && S.ride && !S.paused) return toast('Pause your ride first: Explore uses its own camera');
  if (on) showScreen('ride');
  EX.on = on;
  if (on) { EX.x = camX; EX.paused = false; }
  document.body.classList.toggle('exploring', on);
  $('explorePanel').hidden = !on;
  $('btnExplore').classList.toggle('active', on);
  currentPart = '';
  renderExplore(); render();
  if (!on && !S.ride) showScreen('home');
}
function jumpTo(key) {
  const s0 = Math.floor(EX.x / SEG);
  for (let s = s0 + 1; s < s0 + 3000; s++) if (biomeOfSeg(s) === key) { EX.x = s * SEG + 8; break; }
  render();
}
function renderExplore() {
  $('exPause').textContent = EX.paused ? 'Go' : 'Pause';
  $('exKmh').textContent = EX.kmh + ' km/h';
  $('exBiomes').innerHTML = BIOME_KEYS.map(k => `<button data-biome="${k}">${BIOMES[k].name}</button>`).join('');
  $('exTime').innerHTML = ['auto', 'day', 'dusk', 'night'].map(p =>
    `<button data-part="${p}" class="${EX.part === p ? 'active' : ''}">${p[0].toUpperCase() + p.slice(1)}</button>`).join('');
}
$('btnExplore').onclick = () => toggleExplore();
$('exExit').onclick = () => toggleExplore(false);
$('exPause').onclick = () => { EX.paused = !EX.paused; renderExplore(); };
$('exSpeed').oninput = e => { EX.kmh = exKmh(+e.target.value); $('exKmh').textContent = EX.kmh + ' km/h'; };
$('exBiomes').onclick = e => { const b = e.target.closest('[data-biome]'); if (b) jumpTo(b.dataset.biome); };
$('exTime').onclick = e => { const b = e.target.closest('[data-part]'); if (b) { EX.part = b.dataset.part; currentPart = ''; renderExplore(); render(); } };
EX.kmh = exKmh(+$('exSpeed').value);

document.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || screen !== 'ride') return;
  if (e.key === 'e' || e.key === 'E') return toggleExplore();
  if (EX.on) {
    const sl = $('exSpeed');
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); sl.value = +sl.value + (e.key === 'ArrowUp' ? 5 : -5); sl.oninput({ target: sl }); }
    if (e.key === ' ') { e.preventDefault(); $('exPause').click(); }
    if (e.key === 'Escape') toggleExplore(false);
    return;
  }
  const erg = S.mode === 'erg', wo = woActive();
  const big = erg ? (wo ? 5 : 25) : 1, small = erg ? (wo ? 1 : 5) : .5;
  if (e.key === 'ArrowUp') { e.preventDefault(); adjust(e.shiftKey ? big : small); }
  if (e.key === 'ArrowDown') { e.preventDefault(); adjust(-(e.shiftKey ? big : small)); }
});
document.addEventListener('visibilitychange', () => { if (document.hidden) saveDraft(); else if (trainer?.gatt.connected || demo) keepAwake(); });
addEventListener('pagehide', saveDraft);

// ---------- screens: Home (/) and Ride (/#ride) ----------
// One page, so the trainer connection and a ride in progress survive switching. You always start on Home
// (Start riding →) and come back to it when the ride ends; the hash keeps the browser's Back button working.
let rideEntry = false;                          // we pushed the #ride history entry, so going Home can step back over it
function showScreen(name) {
  if (name === screen) return;
  if (name === 'ride') { history.pushState(null, '', '#ride'); rideEntry = true; }
  else if (rideEntry) { history.back(); return; }  // popstate → applyScreen
  else history.replaceState(null, '', location.pathname + location.search);
  applyScreen();
}
function applyScreen() {
  screen = location.hash === '#ride' ? 'ride' : 'home';
  if (screen === 'home') rideEntry = false;
  if (screen === 'home' && EX.on) toggleExplore(false);
  $('homeScreen').hidden = screen !== 'home';
  $('rideScreen').hidden = screen !== 'ride';
  if (screen === 'ride') { resizeWorld(); render(); } else { renderRides(); renderWorkout(); }
  scrollTo(0, 0);
}
addEventListener('popstate', applyScreen);
$('btnHome').onclick = () => showScreen('home');
$('btnGoRide').onclick = () => showScreen('ride');

if (location.hash === '#ride') history.replaceState(null, '', location.pathname + location.search);   // start on Home
applyScreen();
resizeWorld(); renderTarget(); render();
loadState();
requestAnimationFrame(frame);
}
