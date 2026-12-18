# PixelPedal

> **Open beta.** PixelPedal is early software. Expect rough edges, and expect things to change between versions.
> Please report problems in [Issues](../../issues).

PixelPedal is a small indoor-cycling app. It connects to your smart trainer over Bluetooth, shows your ride stats,
and controls the trainer's resistance, while you ride through a procedurally generated, isometric
pixel-art world printed in a risograph style.

There is no account, no subscription and no cloud: everything runs on your own computer, and your rides are
saved as files on your own disk.

## Features

- **Live stats**: power (3 s), cadence, heart rate, speed, distance, climbing, average power, NP, work (kJ), power zones and a 10-minute power chart.
- **Trainer control**
  - **ERG on**: the trainer holds a target wattage.
  - **ERG off, Slope**: ride a fixed gradient with your gears.
  - **ERG off, Route**: resistance follows the road in the world, rollers and mountain cols included.
- **The world**: an endless road through seven biomes (Meadows, Town, Forest, Lakes, Farmland, Mesas, Alpine), with bridges, a day and night cycle, and real climbs in the Alpine regions. It is the same world every time, and each ride picks up where the last one ended.
- **Training plans**: drop workout files in the `plans/` folder (FIT, ZWO, ERG or MRC). Works with ERG on (the trainer follows the plan) or ERG off (you follow the targets).
- **Ride log**: every ride is saved with a summary and per-second data.
- **Strava sync** (optional): upload rides to Strava as Virtual Rides, automatically or one by one.
- **Ride card**: a shareable image of each ride: the world where you finished, your stats and your power profile.
- **Explore**: fly through the world at any speed to look around, without touching your rides.
- **Demo**: fake trainer data, to try everything without a bike.

## What you need

- **A computer with Python 3** (macOS, Windows or Linux). On macOS, type `python3 --version` in Terminal; if it is missing, macOS offers to install it.
- **Google Chrome or Microsoft Edge.** PixelPedal uses Web Bluetooth, which Safari and Firefox do not support. iPhone, iPad and Apple TV are not supported.
- **A smart trainer that supports Bluetooth FTMS** (Fitness Machine Service). Most trainers from the last few years do, including recent Wahoo KICKR, Tacx/Garmin, Elite, Saris and JetBlack models. Some older trainers only support their own protocols and will not show up.
- Optional: a **Bluetooth heart-rate strap**.

## Install

1. Download PixelPedal: click **Code → Download ZIP** on this page and unzip it, or clone it:
   ```
   git clone https://github.com/cornetthomas/PixelPedal.git
   ```
2. That's it. There is nothing to install: PixelPedal only uses Python's standard library.

## Start PixelPedal

**macOS:** double-click **`PixelPedal.command`** in the PixelPedal folder. A Terminal window starts the app and Chrome
opens on it. The first time, macOS may block it: right-click `PixelPedal.command` → **Open** → **Open**.

**Any system:** open a terminal in the PixelPedal folder and run
```
python3 server.py
```
(on Windows: `py server.py`), then open **http://localhost:8000** in Chrome or Edge.

Keep the terminal window open while you ride: closing it stops PixelPedal.

If port 8000 is already in use, PixelPedal tells you. Run it on another port with `python3 server.py 8001` and open http://localhost:8001.

## Your first ride

1. **Close Zwift, TrainerRoad and any other trainer app**, including on your phone. Most trainers accept only one connection at a time.
2. Click **Connect trainer** and pick your trainer. Click **Heart rate** to add a strap.
3. Set your **FTP** in the Ride panel. Zones, plan targets and presets are all based on it.
4. Choose how the trainer behaves:
   - **ERG switch on**: set target watts with the buttons, or with ↑ ↓ (hold Shift for bigger steps).
   - **ERG switch off → Slope**: pick a gradient.
   - **ERG switch off → Route**: the trainer follows the road. The panel shows the next 2 km and any col coming up.
5. Press **Start ride**. The world only moves during a ride.
6. Press **End ride** (twice, to confirm) to save it.

No trainer yet? Press **Demo**, then **Start ride**.

## Training plans

Put workout files in the **`plans/`** folder (the **Folder** button in the app opens it), then press **Reload**.

Supported formats:

| Format | Where it comes from |
|---|---|
| `.fit` | Workout files from TrainingPeaks, Garmin Connect, intervals.icu and others. Repeats, % FTP and watt targets, power zones, distance steps and "press Next" steps are supported. |
| `.zwo` | XML workouts, which many plan sites can export. |
| `.erg`, `.mrc` | Plain-text course files (minutes and watts or % FTP). |

Pick a plan, press **Load plan**, then **Start ride**. During a plan:
- the current step, target, time left and next step are shown over the world;
- with **ERG on**, the trainer follows the plan (ramps included), and the ± buttons change the plan's intensity in %;
- with **ERG off**, the target stays on screen with a badge showing how close you are;
- **Skip** moves to the next step (it shows **Next** on steps that wait for you).

Four sample plans are included to try.

## Strava

PixelPedal can upload your rides to Strava. It has no server of its own, so it connects through your own Strava API app.
You set this up once:

1. Open [strava.com/settings/api](https://www.strava.com/settings/api) and create an app. Any name, website and icon will do.
   Set **Authorization Callback Domain** to `localhost`.
2. In PixelPedal's **Strava** panel, paste the app's **Client ID** and **Client Secret**, then press **Save keys**.
3. Press **Connect with Strava** and allow uploads.

After that:
- turn on **Auto** to upload each ride when you end it;
- or press **Upload to Strava** on a ride in the Ride log, older rides included;
- uploaded rides show a **View on Strava** link. On Strava they are Virtual Rides, with power, cadence, heart rate, speed and distance.

**Ride card.** When a ride ends, PixelPedal shows a card for it (also under **Ride card** in the Ride log): the world
where you finished, your stats and your power profile. **Download PNG** or **Copy image**, then **Open on Strava** and add
it to the activity. Strava only lets its partner apps attach photos automatically, so this one step is manual.

Demo rides are never uploaded. **Disconnect** revokes PixelPedal's access. The keys and access tokens are stored in
`data/strava.json` on your computer and are only sent to Strava.

## Your data

Everything PixelPedal saves stays in the PixelPedal folder:

| File | What it holds |
|---|---|
| `data/rides.json` | Your ride log: one summary per ride. |
| `data/rides/<date_time>.json` | Every second of each ride (power, cadence, heart rate, speed, grade, plan target). |
| `data/world.json` | Where you are in the world, and your total world distance. |
| `data/strava.json` | Only if you connect Strava: your Strava app keys and access tokens. |

Back up the `data/` folder to keep your rides. Nothing is uploaded anywhere unless you connect Strava.

If a ride is interrupted (browser closed, computer asleep), it is restored, paused, the next time you open PixelPedal: press **Resume**, or **End ride** to save it.

## Troubleshooting

- **My trainer does not show up.** Close every other trainer app (phone included), wake the trainer by pedalling, and check that Chrome is allowed to use Bluetooth (macOS: System Settings → Privacy & Security → Bluetooth). If it still does not appear, your trainer may not support FTMS.
- **The Ride log says "Browser only".** The page was not opened through `server.py`. Start PixelPedal as described above and use http://localhost:8000.
- **404 errors in the terminal for `/api/...`.** Another program is serving port 8000 (often an old `python3 -m http.server`). Stop it, or run PixelPedal on another port.
- **Resistance changes feel too strong or too weak in Route mode.** This is beta tuning. Please open an issue with your trainer model.

## Status

Open beta. Not yet done or known gaps:
- No Garmin Connect export yet (Strava sync is available).
- Bluetooth FTMS trainers only (no ANT+).
- Chrome and Edge only.

## License

**No open-source license is granted.** Copyright © 2026 Thomas Cornet. All rights reserved.

The source is public so people can try the beta and give feedback. You may download and run PixelPedal for your own
personal use during the beta. You may not redistribute, modify for distribution, or use it commercially without
written permission. See [LICENSE](LICENSE).

PixelPedal is an independent project and is not affiliated with any trainer brand or other training app.
