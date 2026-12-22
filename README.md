# PixelPedal

> **Open beta.** PixelPedal is early software. Expect rough edges, and expect things to change between versions.
> Please report problems in [Issues](../../issues).

PixelPedal is a small indoor-cycling app. It connects to your smart trainer over Bluetooth, shows your ride stats,
and controls the trainer's resistance, while you ride through a procedurally generated, isometric
pixel-art world printed in a risograph style.

PixelPedal is a web app: open it in Chrome or Edge and ride. Sign in with an account (backed by [Supabase](https://supabase.com))
to keep your rides, world position and training plans in a database and use them from any computer, or ride as a guest
and keep everything in your browser.

## Features

- **Live stats**: power (3 s), cadence, heart rate, speed, distance, climbing, average power, NP, work (kJ), power zones and a 10-minute power chart.
- **Trainer control**
  - **ERG on**: the trainer holds a target wattage.
  - **ERG off, Slope**: ride a fixed gradient with your gears.
  - **ERG off, Route**: resistance follows the road in the world, rollers and mountain cols included.
- **The world**: an endless road through seven biomes (Meadows, Town, Forest, Lakes, Farmland, Mesas, Alpine), with bridges, a day and night cycle, and real climbs in the Alpine regions. It is the same world every time, and each ride picks up where the last one ended.
- **Training plans**: upload workout files (FIT, ZWO, ERG or MRC). Works with ERG on (the trainer follows the plan) or ERG off (you follow the targets).
- **Ride log**: every ride is saved with a summary and per-second data.
- **Explore**: fly through the world at any speed to look around, without touching your rides.
- **Demo**: fake trainer data, to try everything without a bike.
- **Strava sync** (signed in): upload rides to Strava as Virtual Rides, automatically or one by one.
- **Ride card**: a shareable image of each ride, with the world where you finished, your stats and your power profile.

## What you need

- **Google Chrome or Microsoft Edge** on a computer (macOS, Windows, Linux or ChromeOS). PixelPedal uses Web Bluetooth, which Safari and Firefox do not support. iPhone, iPad and Apple TV are not supported.
- **A smart trainer that supports Bluetooth FTMS** (Fitness Machine Service). Most trainers from the last few years do, including recent Wahoo KICKR, Tacx/Garmin, Elite, Saris and JetBlack models. Some older trainers only support their own protocols and will not show up.
- Optional: a **Bluetooth heart-rate strap**.

## Your first ride

PixelPedal has two screens. You always start on **Home**: your FTP, training plans, ride log and Strava. **Start riding →**
takes you to the **Ride** screen: the world, your live stats and the trainer controls. When the ride ends, you're back on
Home with its ride card. Before you start, **← Home** goes back. Your trainer stays connected on both screens.

1. **Close Zwift, TrainerRoad and any other trainer app**, including on your phone. Most trainers accept only one connection at a time.
2. Click **Connect trainer** and pick your trainer. Click **Heart rate** to add a strap.
3. On **Home**, set your **FTP**. Zones, plan targets and presets are all based on it. Pick a training plan too, if you like.
4. Press **Start riding →** to go to the Ride screen.
5. Choose how the trainer behaves:
   - **ERG switch on**: set target watts with the buttons, or with ↑ ↓ (hold Shift for bigger steps).
   - **ERG switch off → Slope**: pick a gradient.
   - **ERG switch off → Route**: the trainer follows the road. The panel shows the next 2 km and any col coming up.
6. Press **Start ride**. The world only moves during a ride.
7. Press **End ride** (twice, to confirm) to save it.

No trainer yet? Press **Demo**, then **Start ride** on the Ride screen.

## Training plans

On **Home**, press **Upload** in the Training plan panel and pick workout files. Supported formats:

| Format | Where it comes from |
|---|---|
| `.fit` | Workout files from TrainingPeaks, Garmin Connect, intervals.icu and others. Repeats, % FTP and watt targets, power zones, distance steps and "press Next" steps are supported. |
| `.zwo` | XML workouts, which many plan sites can export. |
| `.erg`, `.mrc` | Plain-text course files (minutes and watts or % FTP). |

Pick a plan on Home, press **Load plan**, then **Start riding →** and **Start ride**. During a plan:
- the current step, target, time left and next step are shown over the world;
- with **ERG on**, the trainer follows the plan (ramps included), and the ± buttons change the plan's intensity in %;
- with **ERG off**, the target stays on screen with a badge showing how close you are;
- the Ride screen's **Plan** panel shows the step you're on: **Skip** moves to the next step (it shows **Next** on steps that wait for you), **Unload** drops the plan.

Four sample plans are included to try (marked **· sample**).

Signed in, uploaded plans go to your account. As a guest, they are kept in this browser; when you sign in later, press
**Upload N plans from this browser to your account** to copy them over.

## Strava

Signed in, you can upload your rides to Strava:

1. In the **Strava** panel, press **Connect with Strava** and allow uploads.
2. Turn on **Auto** to upload each ride when you end it, or press **Upload to Strava** on a ride in the Ride log, older rides included.
3. Uploaded rides show a **View on Strava** link. On Strava they are Virtual Rides, with power, cadence, heart rate, speed and distance.

**Ride card.** When a ride ends, PixelPedal shows a card for it (also under **Ride card** in the Ride log): the world
where you finished, your stats and your power profile. **Download PNG** or **Copy image**, then **Open on Strava** and add
it to the activity. Strava only lets its partner apps attach photos automatically, so this one step is manual.

Demo rides are never uploaded. **Disconnect** revokes PixelPedal's access. Your Strava tokens are kept on PixelPedal's
server side (in the database, out of reach of any browser) and are only sent to Strava.

## Your data

| | Signed in | Guest |
|---|---|---|
| Ride log and per-second data | Your account | This browser |
| World position | Your account | This browser |
| FTP | Your account | This browser |
| Uploaded training plans | Your account | This browser |
| Strava connection | Your account (server only) | Not available |

Each account only sees its own data (row level security in Supabase). Guest data stays in the browser it was recorded in:
clearing site data in Chrome deletes it. Sign in to keep it safe.

- **Signing in after riding as a guest:** the Ride log shows **Import N rides saved in this browser**. It copies them, with their
  per-second data, into your account, and moves your world position forward if the guest one was further.
- **Offline:** if a ride can't reach your account, it is kept in the browser and sent the next time PixelPedal opens or the
  connection comes back. Very long rides may only keep their summary in that case.
- **Interrupted rides** (browser closed, computer asleep) are restored, paused, the next time you open PixelPedal: press **Resume**, or **End ride** to save it.
- **Rides from the old Python version** (the `data/` folder) can't be imported by this version. Import them first with the last Python version that has accounts (commit `c1510dc`), while signed in.

## Run it yourself

PixelPedal is a [Next.js](https://nextjs.org) app. You need [Node.js](https://nodejs.org) 20.9 or newer and a Supabase project.

### 1. Set up Supabase

1. Create a project at [supabase.com](https://supabase.com).
2. Open **SQL Editor**, paste [`supabase/migrations/20261218000000_init.sql`](supabase/migrations/20261218000000_init.sql) and run it.
   Then do the same with [`supabase/migrations/20261218010000_plans.sql`](supabase/migrations/20261218010000_plans.sql) (storage for training plans)
   and [`supabase/migrations/20261218020000_strava.sql`](supabase/migrations/20261218020000_strava.sql) (Strava connections).
   With the Supabase CLI you can instead run `supabase link` and `supabase db push`.
3. Under **Authentication → URL Configuration**, set the **Site URL** to where PixelPedal runs (your Vercel address, or
   `http://localhost:8000`) and add the other addresses you use to **Redirect URLs**. The link in the confirmation email goes there.
   Under **Authentication → Sign In / Providers → Email**, turn off **Confirm email** if you don't want to confirm new accounts.

### 2. Set up Strava (optional)

1. Open [strava.com/settings/api](https://www.strava.com/settings/api) and create PixelPedal's app.
   Set **Authorization Callback Domain** to the domain PixelPedal runs on (for example `pixelpedal.vercel.app`;
   `localhost` works for local development).
2. Put its **Client ID** and **Client Secret** in `STRAVA_CLIENT_ID` and `STRAVA_CLIENT_SECRET`, and the Supabase
   **service_role** (secret) key in `SUPABASE_SERVICE_ROLE_KEY`. These three are server-only: never give them a `NEXT_PUBLIC_` name.
3. A new Strava app can connect only 1 athlete (you). To let other riders connect, request more capacity from Strava
   (the app's page on strava.com/settings/api links to the form).

Without these settings, the Strava panel is hidden.

### 3. Run it locally

```
cp .env.example .env.local     # then fill in the Supabase project URL and anon key
npm install
npm run dev
```

Open **http://localhost:8000** in Chrome or Edge. Web Bluetooth works on `localhost` and on https sites only.

Without the two Supabase values, PixelPedal runs for guests only (no sign-in).

### 4. Deploy to Vercel

1. Push the repository to GitHub and import it at [vercel.com/new](https://vercel.com/new). Vercel detects Next.js; keep the defaults.
2. In **Settings → Environment Variables**, add `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY`
   (the anon / publishable key, never the `service_role` or secret key: it is sent to every browser). Redeploy after adding them.
   For Strava, also add `STRAVA_CLIENT_ID`, `STRAVA_CLIENT_SECRET` and `SUPABASE_SERVICE_ROLE_KEY`, and set the Strava app's
   callback domain to your Vercel domain.
3. Add your Vercel address (for example `https://pixelpedal.vercel.app`) to the Supabase **Site URL** or **Redirect URLs**.

Or from a terminal: `npx vercel` to link and deploy, `npx vercel env add` for the variables, `npx vercel --prod` for production.

### Project layout

| Path | What it is |
|---|---|
| `app/page.tsx` | The page: renders the markup and starts the app. |
| `app/markup.ts`, `app/globals.css` | The app's HTML and styles. |
| `lib/pedal.js` | The app: world rendering, Bluetooth trainer control, rides, account and storage. |
| `lib/plans.ts` | FIT, ZWO, ERG and MRC parsers. |
| `lib/idb.js` | Browser storage for guests' ride data and plans. |
| `app/api/strava/`, `lib/server/strava.ts` | Strava connect and upload (server side). |
| `public/plans/` | The sample plans. |
| `supabase/migrations/` | Database tables, access rules and the plans bucket. |

## Troubleshooting

- **My trainer does not show up.** Close every other trainer app (phone included), wake the trainer by pedalling, and check that Chrome is allowed to use Bluetooth (macOS: System Settings → Privacy & Security → Bluetooth). If it still does not appear, your trainer may not support FTMS.
- **Connect trainer does nothing.** Use Chrome or Edge, on an https address or `localhost`. Web Bluetooth is blocked on plain http.
- **The Ride log says "Account · offline".** PixelPedal could not reach Supabase. Rides are kept in the browser and synced later.
- **"Invalid login credentials" right after creating an account.** Confirm your email first (check your inbox), or turn off **Confirm email** in Supabase.
- **The confirmation email opens the wrong address.** Set the Supabase **Site URL** and **Redirect URLs** to where PixelPedal runs.
- **Strava says "Bad Request" with `redirect_uri invalid`.** The Strava app's **Authorization Callback Domain** must be the domain PixelPedal runs on.
- **Other riders can't connect Strava.** New Strava apps allow 1 athlete until Strava raises the app's capacity.
- **Resistance changes feel too strong or too weak in Route mode.** This is beta tuning. Please open an issue with your trainer model.

## Status

Open beta. Not yet done or known gaps:
- No export to Garmin yet (Strava upload is in; ride data is saved).
- Bluetooth FTMS trainers only (no ANT+).
- Chrome and Edge only.

## License

**No open-source license is granted.** Copyright © 2026 Thomas Cornet. All rights reserved.

The source is public so people can try the beta and give feedback. You may download and run PixelPedal for your own
personal use during the beta. You may not redistribute, modify for distribution, or use it commercially without
written permission. See [LICENSE](LICENSE).

PixelPedal is an independent project and is not affiliated with any trainer brand or other training app.
