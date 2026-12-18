// Training plans. Every format is turned into the same list of steps:
//   {label, kind, dur: time|distance|open, value (s or m),
//    unit: ftp|w, lo, hi (lo->hi is a ramp), free (no power target), range}
// Ported from the original server.py; runs in the browser.

export type Step = {
  label: string; kind: string; dur: 'time' | 'distance' | 'open'; value: number | null;
  unit: 'ftp' | 'w'; lo: number | null; hi: number | null; free: boolean; range: number[] | null;
};
export type Plan = { name: string; description: string; steps: Step[]; file: string; format: string };
export type BadPlan = { file: string; name: string; error: string };

export const PLAN_RE = /\.(fit|zwo|erg|mrc)$/i;

function step(label: string, kind: string, dur: Step['dur'], value: number | null, lo: number | null = null,
  hi: number | null = null, unit: Step['unit'] = 'ftp', free = false, range: number[] | null = null): Step {
  if (lo === null) free = true;
  return { label, kind, dur, value, unit, lo, hi: hi === null ? lo : hi, free, range };
}

// --- FIT (Garmin / TrainingPeaks / intervals.icu workout files) --------------
type FitVal = number | string | null;
// base type -> [byte size, reader, invalid value]
const FIT_TYPES: Record<number, [number, (v: DataView, o: number, le: boolean) => number, number | null]> = {
  0: [1, (v, o) => v.getUint8(o), 0xFF], 1: [1, (v, o) => v.getInt8(o), 0x7F], 2: [1, (v, o) => v.getUint8(o), 0xFF],
  3: [2, (v, o, le) => v.getInt16(o, le), 0x7FFF], 4: [2, (v, o, le) => v.getUint16(o, le), 0xFFFF],
  5: [4, (v, o, le) => v.getInt32(o, le), 0x7FFFFFFF], 6: [4, (v, o, le) => v.getUint32(o, le), 0xFFFFFFFF],
  8: [4, (v, o, le) => v.getFloat32(o, le), null], 9: [8, (v, o, le) => v.getFloat64(o, le), null],
  10: [1, (v, o) => v.getUint8(o), 0], 11: [2, (v, o, le) => v.getUint16(o, le), 0], 12: [4, (v, o, le) => v.getUint32(o, le), 0],
  14: [8, (v, o, le) => Number(v.getBigInt64(o, le)), Number(0x7FFFFFFFFFFFFFFFn)],
  15: [8, (v, o, le) => Number(v.getBigUint64(o, le)), Number(0xFFFFFFFFFFFFFFFFn)],
  16: [8, (v, o, le) => Number(v.getBigUint64(o, le)), 0],
};

function fitValue(data: Uint8Array, pos: number, size: number, base: number, le: boolean): FitVal {
  base &= 0x1F;
  if (base === 7) {
    const raw = data.subarray(pos, pos + size), z = raw.indexOf(0);
    const s = new TextDecoder().decode(z < 0 ? raw : raw.subarray(0, z)).trim();
    return s || null;
  }
  const t = FIT_TYPES[base];
  if (!t || size < t[0]) return null;
  const v = t[1](new DataView(data.buffer, data.byteOffset + pos, size), 0, le);
  return v === t[2] ? null : v;
}

/** Every data message as [global message number, {field number: value}]. */
function* readFit(data: Uint8Array): Generator<[number, Record<number, FitVal>]> {
  if (data.length < 12 || new TextDecoder().decode(data.subarray(8, 12)) !== '.FIT') throw new Error('not a FIT file');
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let pos = data[0];
  const end = Math.min(data[0] + dv.getUint32(4, true), data.length);
  const defs: Record<number, { gnum: number; le: boolean; fields: number[][]; dev: number }> = {};
  while (pos < end) {
    const h = data[pos++];
    let local: number, isDef: boolean;
    if (h & 0x80) { local = (h >> 5) & 0x3; isDef = false; }             // compressed timestamp header
    else { local = h & 0x0F; isDef = !!(h & 0x40); }
    if (isDef) {
      const le = data[pos + 1] !== 1;
      const gnum = dv.getUint16(pos + 2, le), n = data[pos + 4];
      pos += 5;
      const fields: number[][] = [];
      for (let k = 0; k < n; k++) fields.push([data[pos + 3 * k], data[pos + 3 * k + 1], data[pos + 3 * k + 2]]);
      pos += 3 * n;
      let dev = 0;
      if (h & 0x20) {                                                    // developer fields: skip their bytes
        const nd = data[pos++];
        for (let k = 0; k < nd; k++) dev += data[pos + 3 * k + 1];
        pos += 3 * nd;
      }
      defs[local] = { gnum, le, fields, dev };
    } else {
      const d = defs[local];
      if (!d) throw new Error('damaged FIT file');
      const rec: Record<number, FitVal> = {};
      for (const [num, size, base] of d.fields) { rec[num] = fitValue(data, pos, size, base, d.le); pos += size; }
      pos += d.dev;
      yield [d.gnum, rec];
    }
  }
}

const FIT_INTENSITY: Record<number, [string, string]> = {
  0: ['Active', 'active'], 1: ['Rest', 'rest'], 2: ['Warm-up', 'warmup'], 3: ['Cool-down', 'cooldown'],
  4: ['Recovery', 'rest'], 5: ['Interval', 'active'], 6: ['Other', 'active'],
};
const FIT_ZONES = [.5, .65, .82, .97, 1.12, 1.35, 1.6];                  // power zone 1..7 as fraction of FTP

/** FIT custom power: 0-1000 = % of FTP, above 1000 = watts + 1000. */
const fitPower = (v: number): [number, Step['unit']] => v > 1000 ? [v - 1000, 'w'] : [v / 100, 'ftp'];

function parseFit(data: Uint8Array, fname: string) {
  let name: string | null = null;
  const raw: Record<number, FitVal>[] = [];
  for (const [gnum, rec] of readFit(data)) {
    if (gnum === 26 && rec[8]) name = rec[8] as string;
    else if (gnum === 27) raw.push(rec);
  }
  if (!raw.length) throw new Error('no workout steps in this FIT file (is it an activity?)');
  if (raw.every(r => r[254] != null)) raw.sort((a, b) => (a[254] as number) - (b[254] as number));

  const num = (v: FitVal) => (v as number | null) ?? null;
  let out: [number, Step][] = [];                                        // (original index, step)
  raw.forEach((r, idx) => {
    const dtype = num(r[1]), dval = num(r[2]);
    if (dtype === 6) {                                                   // repeat until steps complete
      const start = dval || 0, times = Math.max(1, num(r[4]) || 1);
      const block = out.filter(([i]) => start <= i && i < idx).map(([, s]) => s);
      for (let t = 0; t < times - 1; t++) out = out.concat(block.map(s => [idx, { ...s }] as [number, Step]));
      return;
    }
    if (dtype !== null && dtype >= 7 && dtype <= 15) return;             // other repeat kinds: not supported, skip
    let [label, kind] = FIT_INTENSITY[num(r[7]) || 0] || ['Active', 'active'];
    label = (r[0] as string) || label;
    let dur: Step['dur'], value: number | null;
    if (dtype === 0 && dval) { dur = 'time'; value = dval / 1000; }
    else if (dtype === 1 && dval) { dur = 'distance'; value = dval / 100; }
    else { dur = 'open'; value = null; }
    const ttype = num(r[3]), loRaw = num(r[5]), hiRaw = num(r[6]);
    if (ttype === 4 && (loRaw || hiRaw)) {
      const [lo, unit] = fitPower((loRaw || hiRaw)!);
      const [hi] = fitPower((hiRaw || loRaw)!);
      const mid = (lo + hi) / 2;
      out.push([idx, step(label, kind, dur, value, mid, mid, unit, false, hi !== lo ? [lo, hi] : null)]);
    } else if (ttype === 4 && num(r[4])) {
      const zone = num(r[4])!;
      out.push([idx, step(`${label} · Z${zone}`, kind, dur, value, FIT_ZONES[Math.min(7, Math.max(1, zone)) - 1])]);
    } else {
      out.push([idx, step(label, kind, dur, value)]);
    }
  });
  return { name: name || fname, description: '', steps: out.map(([, s]) => s) };
}

// --- ZWO (XML workouts, exported by many plan sites) -------------------------
// ZWO is flat: step elements with attributes inside <workout>. A small reader avoids needing an XML parser.
const unxml = (s: string) => s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_, e: string) =>
  ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()] ??
  String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)));
const textOf = (xml: string, tag: string) => { const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)); return m ? unxml(m[1]).trim() : ''; };

function parseZwo(text: string, fname: string) {
  const body = text.replace(/<!--[\s\S]*?-->/g, '');
  const wo = body.match(/<workout>([\s\S]*?)<\/workout>/);
  if (!wo) throw new Error('no <workout> in this file');
  const steps: Step[] = [];
  for (const m of wo[1].matchAll(/<(\w+)((?:\s+[\w:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*\/?>/g)) {
    const a: Record<string, string> = {};
    for (const at of m[2].matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) a[at[1]] = unxml(at[2] ?? at[3]);
    const num = (k: string, d: number | null = null) => k in a ? parseFloat(a[k]) : d;
    const tag = m[1], dur = num('Duration', 0)!;
    if (tag === 'Warmup' || tag === 'Cooldown' || tag === 'Ramp') {
      const kind = ({ Warmup: 'warmup', Cooldown: 'cooldown' } as Record<string, string>)[tag] || 'active';
      const label = ({ Warmup: 'Warm-up', Cooldown: 'Cool-down' } as Record<string, string>)[tag] || 'Ramp';
      steps.push(step(label, kind, 'time', dur, num('PowerLow', .5), num('PowerHigh', num('PowerLow', .5))));
    } else if (tag === 'SteadyState') {
      const p = num('Power') || ((num('PowerLow', .6)! + num('PowerHigh', .6)!) / 2);
      steps.push(step('Steady', 'active', 'time', dur, p));
    } else if (tag === 'IntervalsT') {
      const on = num('OnPower') || num('PowerOnHigh') || num('PowerOnLow', 1)!;
      const off = num('OffPower') || num('PowerOffHigh') || num('PowerOffLow', .5)!;
      const reps = Math.trunc(num('Repeat', 1)!);
      for (let k = 0; k < reps; k++) {
        steps.push(step(`Interval ${k + 1}/${reps}`, 'active', 'time', num('OnDuration', 60), on));
        steps.push(step('Recover', 'rest', 'time', num('OffDuration', 60), off));
      }
    } else if (tag === 'FreeRide' || tag === 'MaxEffort') {
      steps.push(step(tag === 'FreeRide' ? 'Free ride' : 'Max effort', 'active', 'time', dur));
    }
  }
  if (!steps.length) throw new Error('no steps found');
  const outside = body.replace(wo[0], '');
  return { name: textOf(outside, 'name') || fname, description: textOf(outside, 'description'), steps };
}

// --- ERG / MRC (plain text: minutes, watts or %FTP) --------------------------
function parseErg(text: string, fname: string) {
  let name = fname, unit: Step['unit'] = 'w', inData = false;
  const pts: [number, number][] = [];
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim(), up = s.toUpperCase();
    if (up.startsWith('[COURSE DATA')) inData = true;
    else if (up.startsWith('[END COURSE DATA')) inData = false;
    else if (!inData) {
      if (up.includes('PERCENT')) unit = 'ftp';
      if (up.startsWith('DESCRIPTION') && s.includes('=')) name = s.split('=').slice(1).join('=').trim() || name;
    } else {
      const parts = s.split(/\s+/);
      if (parts.length >= 2) {
        const t = Number(parts[0]), v = Number(parts[1]);
        if (parts[0] !== '' && parts[1] !== '' && !isNaN(t) && !isNaN(v)) pts.push([t, v]);
      }
    }
  }
  const sc = (v: number) => unit === 'ftp' ? v / 100 : v;
  const steps: Step[] = [];
  for (let k = 0; k + 1 < pts.length; k++) {
    const [t0, v0] = pts[k], [t1, v1] = pts[k + 1];
    if (t1 > t0) steps.push(step(v0 !== v1 ? 'Ramp' : 'Steady', 'active', 'time', (t1 - t0) * 60, sc(v0), sc(v1), unit));
  }
  if (!steps.length) throw new Error('no course data found');
  return { name, description: '', steps };
}

/** Parse one workout file. Returns the plan, or {file, name, error} if it can't be read. */
export function parsePlan(bytes: ArrayBuffer | Uint8Array, fname: string): Plan | BadPlan {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dot = fname.lastIndexOf('.');
  const stem = dot > 0 ? fname.slice(0, dot) : fname, ext = dot > 0 ? fname.slice(dot).toLowerCase() : '';
  try {
    const text = () => new TextDecoder().decode(data);
    const plan = ext === '.fit' ? parseFit(data, stem)
      : ext === '.zwo' ? parseZwo(text(), stem)
      : ext === '.erg' || ext === '.mrc' ? parseErg(text(), stem)
      : (() => { throw new Error('not a workout file (.fit, .zwo, .erg or .mrc)'); })();
    return { ...plan, file: fname, format: ext.slice(1) };
  } catch (e) {                                                          // one bad file must not hide the others
    return { file: fname, name: stem, error: e instanceof Error ? e.message : String(e) };
  }
}
