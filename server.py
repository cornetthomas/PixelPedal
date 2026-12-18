#!/usr/bin/env python3
"""PixelPedal local server.

Serves the app, saves rides, and reads training plans:
  data/world.json        world position + total world distance
  data/rides.json        one summary per ride (the ride log)
  data/rides/<id>.json   full per-second samples of each ride
  data/strava.json       your Strava API keys and tokens (only if you connect Strava)
  (when signed in to an account, rides go to Supabase instead: see config.example.js)
  plans/                 drop workout files here: .fit, .zwo, .erg, .mrc
                         (signed in, plans also live in the account and are parsed via /api/plans/parse)

Run:  python3 server.py [port]     then open http://localhost:8000 in Chrome.
"""
import errno
import json
import os
import re
import secrets
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(ROOT, "data")
RIDES_DIR = os.path.join(DATA, "rides")
PLANS = os.path.join(ROOT, "plans")
WORLD = os.path.join(DATA, "world.json")
LOG = os.path.join(DATA, "rides.json")
MAX_BODY = 50 * 1024 * 1024

os.makedirs(RIDES_DIR, exist_ok=True)
os.makedirs(PLANS, exist_ok=True)


def read_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, indent=2)
    os.replace(tmp, path)  # atomic: a crash never leaves a half-written file


# ---------------------------------------------------------------------------
# Training plans. Every format is turned into the same list of steps:
#   {label, kind, dur: time|distance|open, value (s or m),
#    unit: ftp|w, lo, hi (lo->hi is a ramp), free (no power target), range}
# ---------------------------------------------------------------------------

def step(label, kind, dur, value, lo=None, hi=None, unit="ftp", free=False, rng=None):
    if lo is None:
        free = True
    return {"label": label, "kind": kind, "dur": dur, "value": value, "unit": unit,
            "lo": lo, "hi": lo if hi is None else hi, "free": free, "range": rng}


# --- FIT (Garmin / TrainingPeaks / intervals.icu workout files) --------------
FIT_TYPES = {0: ("B", 0xFF), 1: ("b", 0x7F), 2: ("B", 0xFF), 3: ("h", 0x7FFF), 4: ("H", 0xFFFF),
             5: ("i", 0x7FFFFFFF), 6: ("I", 0xFFFFFFFF), 8: ("f", None), 9: ("d", None),
             10: ("B", 0), 11: ("H", 0), 12: ("I", 0), 14: ("q", 0x7FFFFFFFFFFFFFFF),
             15: ("Q", 0xFFFFFFFFFFFFFFFF), 16: ("Q", 0)}


def fit_value(raw, base, endian):
    base &= 0x1F
    if base == 7:
        s = raw.split(b"\0", 1)[0].decode("utf-8", "replace").strip()
        return s or None
    if base not in FIT_TYPES:
        return None
    fmt, invalid = FIT_TYPES[base]
    if len(raw) < struct.calcsize(fmt):
        return None
    v = struct.unpack_from(endian + fmt, raw)[0]
    return None if v == invalid else v


def read_fit(data):
    """Yield (global message number, {field number: value}) for every data message."""
    if len(data) < 12 or data[8:12] != b".FIT":
        raise ValueError("not a FIT file")
    pos, end = data[0], data[0] + struct.unpack_from("<I", data, 4)[0]
    end = min(end, len(data))
    defs = {}
    while pos < end:
        h = data[pos]
        pos += 1
        if h & 0x80:                                   # compressed timestamp header
            local, is_def = (h >> 5) & 0x3, False
        else:
            local, is_def = h & 0x0F, bool(h & 0x40)
        if is_def:
            endian = ">" if data[pos + 1] == 1 else "<"
            gnum = struct.unpack_from(endian + "H", data, pos + 2)[0]
            n = data[pos + 4]
            pos += 5
            fields = [tuple(data[pos + 3 * k: pos + 3 * k + 3]) for k in range(n)]
            pos += 3 * n
            dev = 0
            if h & 0x20:                               # developer fields: skip their bytes
                nd = data[pos]
                pos += 1
                dev = sum(data[pos + 3 * k + 1] for k in range(nd))
                pos += 3 * nd
            defs[local] = (gnum, endian, fields, dev)
        else:
            if local not in defs:
                raise ValueError("damaged FIT file")
            gnum, endian, fields, dev = defs[local]
            rec = {}
            for num, size, base in fields:
                rec[num] = fit_value(data[pos:pos + size], base, endian)
                pos += size
            pos += dev
            yield gnum, rec


FIT_INTENSITY = {0: ("Active", "active"), 1: ("Rest", "rest"), 2: ("Warm-up", "warmup"), 3: ("Cool-down", "cooldown"),
                 4: ("Recovery", "rest"), 5: ("Interval", "active"), 6: ("Other", "active")}
FIT_ZONES = [.5, .65, .82, .97, 1.12, 1.35, 1.6]      # power zone 1..7 as fraction of FTP


def fit_power(v):
    """FIT custom power: 0-1000 = % of FTP, above 1000 = watts + 1000."""
    return (v - 1000, "w") if v > 1000 else (v / 100, "ftp")


def parse_fit(data, fname):
    name, raw = None, []
    for gnum, rec in read_fit(data):
        if gnum == 26 and rec.get(8):
            name = rec[8]
        elif gnum == 27:
            raw.append(rec)
    if not raw:
        raise ValueError("no workout steps in this FIT file (is it an activity?)")
    if all(r.get(254) is not None for r in raw):
        raw.sort(key=lambda r: r[254])

    out = []                                           # (original index, step)
    for idx, r in enumerate(raw):
        dtype, dval = r.get(1), r.get(2)
        if dtype == 6:                                 # repeat until steps complete
            start, times = dval or 0, max(1, r.get(4) or 1)
            block = [s for (i, s) in out if start <= i < idx]
            for _ in range(times - 1):
                out += [(idx, dict(s)) for s in block]
            continue
        if dtype in (7, 8, 9, 10, 11, 12, 13, 14, 15):  # other repeat kinds: not supported, skip
            continue
        label, kind = FIT_INTENSITY.get(r.get(7) or 0, ("Active", "active"))
        label = r.get(0) or label
        if dtype == 0 and dval:
            dur, value = "time", dval / 1000
        elif dtype == 1 and dval:
            dur, value = "distance", dval / 100
        else:
            dur, value = "open", None
        ttype, lo_raw, hi_raw = r.get(3), r.get(5), r.get(6)
        if ttype == 4 and (lo_raw or hi_raw):
            lo, unit = fit_power(lo_raw or hi_raw)
            hi, _ = fit_power(hi_raw or lo_raw)
            mid = (lo + hi) / 2
            out.append((idx, step(label, kind, dur, value, mid, mid, unit, rng=[lo, hi] if hi != lo else None)))
        elif ttype == 4 and r.get(4):
            z = FIT_ZONES[min(7, max(1, r[4])) - 1]
            out.append((idx, step(f"{label} · Z{r[4]}", kind, dur, value, z)))
        else:
            out.append((idx, step(label, kind, dur, value)))
    return {"name": name or fname, "description": "", "steps": [s for _, s in out]}


# --- ZWO (XML workouts, exported by many plan sites) -------------------------
def parse_zwo(text, fname):
    root = ET.fromstring(text)
    wo = root.find("workout")
    if wo is None:
        raise ValueError("no <workout> in this file")
    steps = []
    for el in wo:
        a = el.attrib
        num = lambda k, d=None: float(a[k]) if k in a else d
        tag, dur = el.tag, num("Duration", 0)
        if tag in ("Warmup", "Cooldown", "Ramp"):
            kind = {"Warmup": "warmup", "Cooldown": "cooldown"}.get(tag, "active")
            label = {"Warmup": "Warm-up", "Cooldown": "Cool-down"}.get(tag, "Ramp")
            steps.append(step(label, kind, "time", dur, num("PowerLow", .5), num("PowerHigh", num("PowerLow", .5))))
        elif tag == "SteadyState":
            p = num("Power") or ((num("PowerLow", .6) + num("PowerHigh", .6)) / 2)
            steps.append(step("Steady", "active", "time", dur, p))
        elif tag == "IntervalsT":
            on_p = num("OnPower") or num("PowerOnHigh") or num("PowerOnLow", 1)
            off_p = num("OffPower") or num("PowerOffHigh") or num("PowerOffLow", .5)
            reps = int(num("Repeat", 1))
            for k in range(reps):
                steps.append(step(f"Interval {k + 1}/{reps}", "active", "time", num("OnDuration", 60), on_p))
                steps.append(step("Recover", "rest", "time", num("OffDuration", 60), off_p))
        elif tag in ("FreeRide", "MaxEffort"):
            steps.append(step("Free ride" if tag == "FreeRide" else "Max effort", "active", "time", dur))
    if not steps:
        raise ValueError("no steps found")
    return {"name": root.findtext("name") or fname, "description": (root.findtext("description") or "").strip(), "steps": steps}


# --- ERG / MRC (plain text: minutes, watts or %FTP) --------------------------
def parse_erg(text, fname):
    name, unit, pts, in_data = fname, "w", [], False
    for line in text.splitlines():
        s = line.strip()
        up = s.upper()
        if up.startswith("[COURSE DATA"):
            in_data = True
        elif up.startswith("[END COURSE DATA"):
            in_data = False
        elif not in_data:
            if "PERCENT" in up:
                unit = "ftp"
            if up.startswith("DESCRIPTION") and "=" in s:
                name = s.split("=", 1)[1].strip() or name
        else:
            parts = s.split()
            if len(parts) >= 2:
                try:
                    pts.append((float(parts[0]), float(parts[1])))
                except ValueError:
                    pass
    steps = []
    for (t0, v0), (t1, v1) in zip(pts, pts[1:]):
        if t1 > t0:
            sc = (lambda v: v / 100) if unit == "ftp" else (lambda v: v)
            steps.append(step("Ramp" if v0 != v1 else "Steady", "active", "time", (t1 - t0) * 60, sc(v0), sc(v1), unit))
    if not steps:
        raise ValueError("no course data found")
    return {"name": name, "description": "", "steps": steps}


PLAN_EXTS = (".fit", ".zwo", ".erg", ".mrc")


def parse_plan(data, fname):
    """Parse one workout file's bytes. Returns the plan, or {file, name, error} if it can't be read."""
    stem, ext = os.path.splitext(fname)
    ext = ext.lower()
    try:
        if ext == ".fit":
            plan = parse_fit(data, stem)
        elif ext == ".zwo":
            plan = parse_zwo(data.decode("utf-8", "replace"), stem)
        elif ext in (".erg", ".mrc"):
            plan = parse_erg(data.decode("utf-8", "replace"), stem)
        else:
            raise ValueError("not a workout file (.fit, .zwo, .erg or .mrc)")
        plan.update(file=fname, format=ext[1:])
        return plan
    except Exception as e:  # one bad file must not hide the others
        return {"file": fname, "name": stem, "error": str(e)}


def load_plans():
    plans = []
    for fname in sorted(os.listdir(PLANS), key=str.lower):
        path = os.path.join(PLANS, fname)
        if not os.path.isfile(path) or os.path.splitext(fname)[1].lower() not in PLAN_EXTS:
            continue
        with open(path, "rb") as f:
            plans.append(parse_plan(f.read(), fname))
    return plans


# ---------------------------------------------------------------------------
# Strava sync. PixelPedal has no cloud, so each rider uses their own Strava API
# application (www.strava.com/settings/api, callback domain "localhost").
# Keys and tokens stay in data/strava.json on this computer.
# ---------------------------------------------------------------------------
STRAVA = os.path.join(DATA, "strava.json")
STRAVA_API = "https://www.strava.com/api/v3"
STRAVA_LOCK = threading.Lock()                        # one token refresh / upload at a time
OAUTH_STATES = set()


class StravaError(Exception):
    pass


def strava_cfg():
    return read_json(STRAVA, {})


def strava_public(cfg=None):
    cfg = strava_cfg() if cfg is None else cfg
    return {"configured": bool(cfg.get("client_id") and cfg.get("client_secret")),
            "connected": bool(cfg.get("refresh_token")),
            "athlete": cfg.get("athlete"), "auto": bool(cfg.get("auto")),
            "clientId": cfg.get("client_id") or ""}


def http_json(method, url, data=None, headers=None, raw=None):
    """Call the Strava API; return parsed JSON or raise StravaError with Strava's message."""
    body, hdrs = raw, dict(headers or {})
    if data is not None:
        body = urllib.parse.urlencode(data).encode()
        hdrs["Content-Type"] = "application/x-www-form-urlencoded"
    req = urllib.request.Request(url, data=body, method=method, headers=hdrs)
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            return json.loads(res.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            info = json.loads(e.read() or b"{}")
            errs = "; ".join(f"{x.get('field', '')} {x.get('code', '')}".strip() for x in info.get("errors") or [])
            msg = info.get("message", "") + (f" ({errs})" if errs else "")
        except ValueError:
            msg = ""
        raise StravaError(f"Strava said {e.code}: {msg or e.reason}") from None
    except (urllib.error.URLError, socket.timeout) as e:
        raise StravaError(f"Could not reach Strava: {getattr(e, 'reason', e)}") from None


def strava_save_tokens(cfg, tok):
    cfg.update(access_token=tok["access_token"], refresh_token=tok["refresh_token"], expires_at=tok["expires_at"])
    if tok.get("athlete"):
        a = tok["athlete"]
        cfg["athlete"] = {"id": a.get("id"), "name": f"{a.get('firstname', '')} {a.get('lastname', '')}".strip()}
    write_json(STRAVA, cfg)


def strava_token():
    """A valid access token, refreshed when it is about to expire (they last 6 hours)."""
    cfg = strava_cfg()
    if not cfg.get("refresh_token"):
        raise StravaError("Not connected to Strava")
    if cfg.get("expires_at", 0) - 120 > time.time():
        return cfg["access_token"]
    tok = http_json("POST", "https://www.strava.com/oauth/token", {
        "client_id": cfg["client_id"], "client_secret": cfg["client_secret"],
        "grant_type": "refresh_token", "refresh_token": cfg["refresh_token"]})
    strava_save_tokens(cfg, tok)
    return tok["access_token"]


def iso(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone(timezone.utc).replace(microsecond=0)


def ride_tcx(ride, samples):
    """A TCX file (Garmin XML) with one trackpoint per second: time, distance, altitude, HR, cadence, power, speed."""
    start = parse_iso(ride["start"])
    alt, prev_km, pts = 100.0, 0.0, []
    for s in samples:
        km = float(s.get("km") or 0)
        alt = max(0.0, alt + float(s.get("grade") or 0) / 100 * (km - prev_km) * 1000)
        prev_km = km
        x = [f"<Time>{iso(start + timedelta(seconds=int(s.get('t') or 0)))}</Time>",
             f"<AltitudeMeters>{alt:.1f}</AltitudeMeters>", f"<DistanceMeters>{km * 1000:.1f}</DistanceMeters>"]
        if s.get("hr"):
            x.append(f"<HeartRateBpm><Value>{int(s['hr'])}</Value></HeartRateBpm>")
        if s.get("cad") is not None:
            x.append(f"<Cadence>{int(s['cad'])}</Cadence>")
        x.append(f"<Extensions><ns3:TPX><ns3:Speed>{float(s.get('kmh') or 0) / 3.6:.2f}</ns3:Speed>"
                 f"<ns3:Watts>{int(s.get('p') or 0)}</ns3:Watts></ns3:TPX></Extensions>")
        pts.append("<Trackpoint>" + "".join(x) + "</Trackpoint>")
    hr = ""
    if ride.get("avgHr") and ride.get("maxHr"):
        hr = (f"<AverageHeartRateBpm><Value>{ride['avgHr']}</Value></AverageHeartRateBpm>"
              f"<MaximumHeartRateBpm><Value>{ride['maxHr']}</Value></MaximumHeartRateBpm>")
    return ('<?xml version="1.0" encoding="UTF-8"?>\n'
            '<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2" '
            'xmlns:ns3="http://www.garmin.com/xmlschemas/ActivityExtension/v2">'
            f'<Activities><Activity Sport="Biking"><Id>{iso(start)}</Id><Lap StartTime="{iso(start)}">'
            f'<TotalTimeSeconds>{int(ride.get("movingTimeS") or len(samples))}</TotalTimeSeconds>'
            f'<DistanceMeters>{float(ride.get("distanceKm") or 0) * 1000:.1f}</DistanceMeters>'
            f'<Calories>{int(ride.get("workKJ") or 0)}</Calories>{hr}'
            '<Intensity>Active</Intensity><TriggerMethod>Manual</TriggerMethod>'
            f'<Track>{"".join(pts)}</Track></Lap>'
            '</Activity></Activities></TrainingCenterDatabase>').encode()


def ride_title(ride):
    if ride.get("plan"):
        return f"PixelPedal · {ride['plan']['name']}"
    h = datetime.fromisoformat(ride["start"].replace("Z", "+00:00")).astimezone().hour
    part = "Morning" if 5 <= h < 12 else "Afternoon" if 12 <= h < 17 else "Evening" if 17 <= h < 22 else "Night"
    return f"{part} ride in PixelPedal"


def ride_description(ride):
    lines = []
    p = ride.get("plan")
    if p:
        done = "completed" if p.get("completed") else "%s/%s steps" % (p.get("stepsDone"), p.get("steps"))
        lines.append(f"Plan {p['name']}: {done}")
    lines.append("Ridden in PixelPedal.")
    return "\n".join(lines)


def multipart(fields, fname, content):
    boundary = "----pixelpedal" + secrets.token_hex(12)
    body = b"".join(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode()
                    for k, v in fields.items())
    body += (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{fname}"\r\n'
             'Content-Type: application/xml\r\n\r\n').encode() + content + f"\r\n--{boundary}--\r\n".encode()
    return body, f"multipart/form-data; boundary={boundary}"


def strava_upload(rid, given=None):
    """Upload one ride; return its log entry with a `strava` record ({activityId} or {error}).
    `given` is {ride, samples} for a ride kept in an account: it is not on disk, and nothing is written."""
    path = os.path.join(RIDES_DIR, rid + ".json")
    saved = given if given else read_json(path, None)
    if not saved or not isinstance(saved.get("ride"), dict):
        raise StravaError("Ride file not found")
    ride, samples = saved["ride"], saved.get("samples") or []
    ride["id"] = rid
    if ride.get("demo"):
        raise StravaError("Demo rides use fake data and are not uploaded")
    if len(samples) < 2:
        raise StravaError("This ride has no per-second data to upload")
    if (ride.get("strava") or {}).get("activityId"):
        return ride

    auth = {"Authorization": f"Bearer {strava_token()}"}
    body, ctype = multipart({"data_type": "tcx", "trainer": "1", "external_id": f"pixelpedal-{rid}",
                             "name": ride_title(ride), "description": ride_description(ride)},
                            rid + ".tcx", ride_tcx(ride, samples))
    up = http_json("POST", STRAVA_API + "/uploads", raw=body, headers={**auth, "Content-Type": ctype})

    result = None
    for _ in range(30):                                # Strava processes uploads in the background
        if up.get("activity_id"):
            result = {"activityId": up["activity_id"]}
            break
        if up.get("error"):
            dup = re.search(r"duplicate of .*?(\d{5,})", up["error"])
            if not dup:
                raise StravaError("Strava rejected the ride: " + re.sub(r"<[^>]+>", "", up["error"]))
            result = {"activityId": int(dup.group(1)), "duplicate": True}
            break
        time.sleep(2)
        up = http_json("GET", f"{STRAVA_API}/uploads/{up['id']}", headers=auth)
    if result is None:
        raise StravaError("Strava is still processing the upload: check your Strava feed in a minute")

    if not result.get("duplicate"):
        try:                                           # show it as a virtual ride, like other indoor apps
            http_json("PUT", f"{STRAVA_API}/activities/{result['activityId']}",
                      raw=json.dumps({"sport_type": "VirtualRide", "trainer": True}).encode(),
                      headers={**auth, "Content-Type": "application/json"})
        except StravaError:
            pass
    result["at"] = iso(datetime.now(timezone.utc))
    ride["strava"] = result
    if given:
        return ride
    write_json(path, saved)
    log = read_json(LOG, [])
    for r in log:
        if r.get("id") == rid:
            r["strava"] = result
    write_json(LOG, log)
    return ride


CALLBACK_PAGE = """<!DOCTYPE html><meta charset="utf-8"><title>PixelPedal</title>
<p style="font:16px -apple-system,sans-serif;margin:40px">%s</p>
<script>setTimeout(() => location.replace('/'), %d)</script>"""


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def send_json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def read_body(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY:
            raise ValueError("body too large")
        return json.loads(self.rfile.read(length) or b"{}")

    def do_GET(self):
        if self.path == "/api/state":
            return self.send_json({
                "world": read_json(WORLD, {"position": 0, "totalKm": 0}),
                "rides": read_json(LOG, []),
            })
        if self.path == "/api/plans":
            return self.send_json(load_plans())
        m = re.fullmatch(r"/api/rides/([0-9A-Za-z_-]{1,40})", self.path)
        if m:                                          # one ride with its samples (used to import into an account)
            ride = read_json(os.path.join(RIDES_DIR, m.group(1) + ".json"), None)
            return self.send_json(ride) if ride else self.send_json({"ok": False, "error": "no such ride"}, 404)
        if self.path == "/api/strava":
            return self.send_json(strava_public())
        if self.path == "/strava/connect":
            return self.strava_connect()
        if self.path.startswith("/strava/callback"):
            return self.strava_callback()
        return super().do_GET()

    # --- Strava OAuth: the browser goes to Strava and comes back to /strava/callback
    def redirect_uri(self):
        return f"http://localhost:{self.server.server_address[1]}/strava/callback"

    def send_page(self, msg, delay=1500, code=200):
        body = (CALLBACK_PAGE % (msg, delay)).encode()
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def strava_connect(self):
        cfg = strava_cfg()
        if not cfg.get("client_id"):
            return self.send_page("Add your Strava Client ID and Secret in PixelPedal first.", 3000, 400)
        state = secrets.token_urlsafe(16)
        OAUTH_STATES.add(state)
        url = "https://www.strava.com/oauth/authorize?" + urllib.parse.urlencode({
            "client_id": cfg["client_id"], "redirect_uri": self.redirect_uri(), "response_type": "code",
            "approval_prompt": "auto", "scope": "activity:write", "state": state})
        self.send_response(302)
        self.send_header("Location", url)
        self.end_headers()

    def strava_callback(self):
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        arg = lambda k: (q.get(k) or [""])[0]
        if arg("state") not in OAUTH_STATES:
            return self.send_page("This Strava link has expired. Press Connect in PixelPedal again.", 3000, 400)
        OAUTH_STATES.discard(arg("state"))
        if arg("error") or not arg("code"):
            return self.send_page("Strava was not connected.", 2000)
        if "activity:write" not in arg("scope"):
            return self.send_page("PixelPedal needs permission to upload activities. Press Connect again and "
                                  "keep “Upload your activities” ticked.", 5000)
        cfg = strava_cfg()
        try:
            with STRAVA_LOCK:
                tok = http_json("POST", "https://www.strava.com/oauth/token", {
                    "client_id": cfg.get("client_id"), "client_secret": cfg.get("client_secret"),
                    "code": arg("code"), "grant_type": "authorization_code"})
                strava_save_tokens(cfg, tok)
        except (StravaError, KeyError) as e:
            return self.send_page(f"Strava was not connected: {e}", 5000, 502)
        name = (cfg.get("athlete") or {}).get("name") or "your account"
        return self.send_page(f"Connected to Strava as {name}. Back to PixelPedal…")

    def strava_post(self, body):
        if self.path == "/api/strava/config":
            cid = re.sub(r"\D", "", str(body.get("clientId", "")))
            secret = re.sub(r"[^0-9A-Za-z]", "", str(body.get("clientSecret", "")))
            if not cid or not secret:
                return self.send_json({"ok": False, "error": "Enter both the Client ID and the Client Secret"}, 400)
            with STRAVA_LOCK:
                cfg = strava_cfg()
                if cfg.get("client_id") != cid:        # another app: its tokens do not carry over
                    cfg = {"auto": cfg.get("auto", False)}
                cfg.update(client_id=cid, client_secret=secret)
                write_json(STRAVA, cfg)
            return self.send_json({"ok": True, "strava": strava_public(cfg)})

        if self.path == "/api/strava/auto":
            with STRAVA_LOCK:
                cfg = strava_cfg()
                cfg["auto"] = bool(body.get("auto"))
                write_json(STRAVA, cfg)
            return self.send_json({"ok": True, "strava": strava_public(cfg)})

        if self.path == "/api/strava/disconnect":
            with STRAVA_LOCK:
                cfg = strava_cfg()
                if cfg.get("access_token"):
                    try:
                        http_json("POST", "https://www.strava.com/oauth/deauthorize",
                                  {"access_token": cfg["access_token"]})
                    except StravaError:
                        pass                           # forget the tokens locally anyway
                for k in ("access_token", "refresh_token", "expires_at", "athlete"):
                    cfg.pop(k, None)
                write_json(STRAVA, cfg)
            return self.send_json({"ok": True, "strava": strava_public(cfg)})

        if self.path == "/api/strava/upload":
            rid = re.sub(r"[^0-9A-Za-z_-]", "", str(body.get("id", "")))[:40]
            try:
                with STRAVA_LOCK:
                    given = body if isinstance(body.get("ride"), dict) else None
                    ride = strava_upload(rid, given)
            except StravaError as e:
                return self.send_json({"ok": False, "error": str(e)}, 502)
            return self.send_json({"ok": True, "ride": ride})

        self.send_error(404)

    def do_POST(self):
        if self.path.startswith("/api/plans/parse?"):  # raw workout file bytes in, parsed plan out (plans kept in an account)
            name = parse_qs(urlsplit(self.path).query).get("name", [""])[0]
            name = os.path.basename(name.replace("\\", "/"))[:200]
            length = int(self.headers.get("Content-Length") or 0)
            if not name or length > MAX_BODY:
                return self.send_json({"ok": False, "error": "missing file name or file too large"}, 400)
            return self.send_json(parse_plan(self.rfile.read(length), name))

        try:
            body = self.read_body()
        except ValueError as e:
            return self.send_json({"ok": False, "error": str(e)}, 400)

        if self.path.startswith("/api/strava/"):
            # only PixelPedal's own page may use the Strava account, not other websites open in the browser
            origin = urllib.parse.urlsplit(self.headers.get("Origin") or "").hostname
            if origin not in (None, "localhost", "127.0.0.1", "::1"):
                return self.send_json({"ok": False, "error": "forbidden"}, 403)
            return self.strava_post(body)

        if self.path == "/api/rides":
            ride = body.get("ride") or {}
            rid = re.sub(r"[^0-9A-Za-z_-]", "", str(ride.get("id", "")))[:40]
            if not rid:
                return self.send_json({"ok": False, "error": "missing ride id"}, 400)
            ride["id"] = rid
            write_json(os.path.join(RIDES_DIR, rid + ".json"),
                       {"ride": ride, "samples": body.get("samples", [])})
            log = [r for r in read_json(LOG, []) if r.get("id") != rid]
            log.append(ride)
            write_json(LOG, log)
            if isinstance(body.get("world"), dict):
                write_json(WORLD, body["world"])
            return self.send_json({"ok": True, "ride": ride})

        if self.path == "/api/world":
            write_json(WORLD, body)
            return self.send_json({"ok": True})

        if self.path == "/api/plans/open":            # reveal the plans folder in Finder
            try:
                if sys.platform == "win32":
                    os.startfile(PLANS)
                else:
                    subprocess.Popen(["open" if sys.platform == "darwin" else "xdg-open", PLANS])
            except OSError as e:
                return self.send_json({"ok": False, "error": str(e)}, 500)
            return self.send_json({"ok": True})

        self.send_error(404)

    def log_message(self, fmt, *args):
        if "/api/" in (str(args[0]) if args else ""):
            super().log_message(fmt, *args)


class V6Server(ThreadingHTTPServer):
    address_family = socket.AF_INET6


def port_taken(port):
    """True if something already answers on localhost:port (IPv4 or IPv6)."""
    for host in ("127.0.0.1", "::1"):
        try:
            socket.create_connection((host, port), timeout=0.3).close()
            return True
        except OSError:
            pass
    return False


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    # "localhost" can mean 127.0.0.1 or ::1 depending on the browser, so listen on both (loopback only)
    servers = []
    try:
        if port_taken(port):
            raise OSError(errno.EADDRINUSE, "in use")
        servers.append(ThreadingHTTPServer(("127.0.0.1", port), Handler))
        try:
            servers.append(V6Server(("::1", port), Handler))
        except OSError as e:
            if e.errno == errno.EADDRINUSE:
                raise
    except OSError as e:
        if e.errno != errno.EADDRINUSE:
            raise
        print(f"Port {port} is already in use by another program (an old `python3 -m http.server`?).")
        print(f"Stop it with Ctrl+C in its terminal, or find it with:  lsof -nP -iTCP:{port} -sTCP:LISTEN")
        print(f"Or run PixelPedal on another port:  python3 server.py {port + 1}")
        sys.exit(1)
    print(f"PixelPedal running at http://localhost:{port}")
    print(f"  rides saved in  {DATA}")
    print(f"  plans read from {PLANS}")
    for s in servers[1:]:
        threading.Thread(target=s.serve_forever, daemon=True).start()
    try:
        servers[0].serve_forever()
    except KeyboardInterrupt:
        print("\nPixelPedal stopped.")
