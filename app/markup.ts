// The page markup, moved as is from the original index.html. lib/pedal.js finds its elements by id.
export const MARKUP = String.raw`<header>
  <div class="brand"><i></i>PIXELPEDAL</div>
  <nav class="screens"><button id="navHome">Home</button><button id="navRide">Ride</button></nav>
  <button id="btnTrainer" class="primary"><span class="dot" id="dotTrainer"></span><span id="lblTrainer">Connect trainer</span></button>
  <button id="btnHR"><span class="dot" id="dotHR"></span><span id="lblHR">Heart rate</span></button>
  <div class="spacer"></div>
  <div class="worldTag">WORLD <b id="hdrWorld">0.00</b> km</div>
  <button id="btnExplore">Explore</button>
  <button id="btnDemo">Demo</button>
  <span class="acct" id="acctEmail" hidden></span>
  <button id="btnAccount" hidden>Sign in</button>
</header>

<main id="rideScreen" class="ridescreen" hidden>
  <section class="left">
    <div class="card world" id="worldBox">
      <canvas id="world"></canvas>
      <div class="hud">
        <div class="tag">
          <div class="label">Power · 3s</div>
          <div class="power"><span id="vPower">0</span><small>W</small></div>
          <div class="zonepill" id="vZone">Z1 · Recovery</div>
        </div>
        <div class="tag wotag" id="woTag" hidden>
          <div class="label" id="woStep">Step</div>
          <div class="v"><span id="woTarget">0</span><small id="woUnit">W</small><span class="wodelta" id="woDelta"></span></div>
          <div class="wosub"><span id="woLeft">0:00</span> · <span id="woNext"></span></div>
          <div class="wobar"><i id="woBar"></i></div>
        </div>
        <div class="hudright">
          <div class="tag"><div class="label">Cadence</div><div class="v"><span id="vCad">0</span><small>rpm</small></div></div>
          <div class="tag"><div class="label">Heart</div><div class="v"><span id="vHR">--</span><small>bpm</small></div></div>
        </div>
      </div>
      <div class="tag gradeTag" id="gradeTag"><div class="label" id="vClimb">Road</div><div class="v" id="vGrade">0.0%</div></div>
      <div class="tag placeTag"><div class="label" id="vDayPart">Day</div><div class="v" id="vBiome">Meadows</div></div>
      <div class="tag explore" id="explorePanel" hidden>
        <div class="exrow">
          <span class="label">Explore</span>
          <button id="exPause">Pause</button>
          <input type="range" id="exSpeed" min="0" max="100" value="42">
          <b id="exKmh">150 km/h</b>
          <span class="label" id="exPos">0.0 km</span>
          <button id="exExit">Exit</button>
        </div>
        <div class="exrow"><span class="label">Jump</span><span class="exrow" id="exBiomes"></span></div>
        <div class="exrow"><span class="label">Time</span><span class="exrow" id="exTime"></span></div>
      </div>
    </div>

    <div class="grid">
      <div class="card stat"><div class="label">Time</div><div class="v" id="vTime">0:00</div></div>
      <div class="card stat"><div class="label">Speed</div><div class="v"><span id="vSpeed">0.0</span><small>km/h</small></div></div>
      <div class="card stat"><div class="label">Distance</div><div class="v"><span id="vDist">0.00</span><small>km</small></div></div>
      <div class="card stat"><div class="label">Climb</div><div class="v"><span id="vAsc">0</span><small>m</small></div></div>
      <div class="card stat"><div class="label">Avg power</div><div class="v"><span id="vAvg">0</span><small>W</small></div></div>
      <div class="card stat"><div class="label">NP</div><div class="v"><span id="vNP">0</span><small>W</small></div></div>
      <div class="card stat"><div class="label">Work</div><div class="v"><span id="vKJ">0</span><small>kJ</small></div></div>
      <div class="card stat"><div class="label">Avg HR</div><div class="v"><span id="vAvgHR">--</span><small>bpm</small></div></div>
    </div>

    <div class="card chartwrap">
      <div class="label" style="margin-bottom:6px">Power · last 10 min</div>
      <canvas id="chart"></canvas>
    </div>
  </section>

  <aside>
    <div class="card panel">
      <div class="panelhead"><span class="label">Ride</span><span class="label" id="rideStatus">Not started</span></div>
      <div class="ridebtns">
        <button id="btnRide" class="go">Start ride</button>
        <button id="btnPause" disabled>Pause</button>
      </div>
      <div class="row"><span class="label">FTP</span><b id="rideFtp">200 W</b></div>
    </div>

    <div class="card panel">
      <div class="panelhead"><span class="label">Resistance</span><button class="switch on" id="ergSwitch"><i></i>ERG</button></div>
      <div class="tabs two" id="offTabs">
        <button id="tabSim">Slope</button>
        <button id="tabRoute">Route</button>
      </div>
      <div class="target">
        <div class="v" id="vTarget">150<small>W</small></div>
        <div class="sub" id="vTargetSub">75% FTP</div>
      </div>
      <div class="steps" id="steps"></div>
      <div class="presets" id="presets"></div>
      <div id="profileWrap">
        <div class="label" style="margin-bottom:6px" id="profileLabel">Next 2 km</div>
        <canvas id="profile"></canvas>
      </div>
      <div class="hint" id="hint">↑ ↓ adjust · shift = bigger steps</div>
    </div>

    <div class="card panel" id="ridePlan" hidden>
      <div class="panelhead"><span class="label">Plan</span><span class="label" id="ridePlanState"></span></div>
      <div class="rideplanname" id="ridePlanName"></div>
      <div class="planctl">
        <button id="btnPlanSkip" disabled>Skip</button>
        <button id="btnPlanUnload" class="mini">Unload</button>
      </div>
    </div>
  </aside>
</main>

<main id="homeScreen" class="home">
  <div class="homecol">
    <div class="card panel herocard">
      <div class="panelhead"><span class="label">Ride</span><span class="label" id="homeRideState">Ready</span></div>
      <button id="btnGoRide" class="go big">Start riding →</button>
      <div class="herosub" id="homePlan"></div>
      <div class="row"><span class="label">FTP</span><input type="number" id="inFtp" min="50" max="600"></div>
      <p class="sv-help">Zones, plan targets and presets are all based on your FTP.</p>
    </div>

    <div class="card panel">
      <div class="panelhead"><span class="label">Training plan</span>
        <span class="planbtns"><button id="btnPlanUpload" class="mini" title="Add FIT, ZWO, ERG or MRC workout files">Upload</button><button id="btnPlanReload" class="mini" title="Reload your plans">Reload</button></span></div>
      <input type="file" id="planFile" accept=".fit,.zwo,.erg,.mrc" multiple hidden>
      <button id="btnPlanSync" hidden></button>
      <select id="planSelect"></select>
      <div class="planinfo" id="planInfo"></div>
      <canvas id="planChart"></canvas>
      <div class="planctl one">
        <button id="btnPlanGo" class="go" disabled>Load plan</button>
      </div>
    </div>

  </div>
  <div class="homecol">
    <div class="card panel">
      <div class="panelhead"><span class="label">Ride log</span><span class="label" id="storeStatus">…</span></div>
      <div class="totals">
        <div><span class="label">World</span><b id="vWorldKm">0.0 km</b></div>
        <div><span class="label">Rides</span><b id="vRideCount">0</b></div>
      </div>
      <button id="btnImport" hidden></button>
      <ul id="rideList"></ul>
    </div>

    <div class="card panel" id="svPanel">
      <div class="panelhead"><span class="label">Strava</span><span class="label" id="svStatus">…</span></div>
      <div id="svSignin" hidden>
        <p class="sv-help">Sign in to upload your rides to Strava.</p>
      </div>
      <div id="svConnect" hidden>
        <p class="sv-help">Connect your Strava account to upload your rides as Virtual Rides.</p>
        <div class="sv-actions"><button id="svGo" class="strava">Connect with Strava</button></div>
      </div>
      <div id="svOn" hidden>
        <div class="row"><span>Upload rides when they end</span><button id="svAuto" class="switch"><i></i>Auto</button></div>
        <p class="sv-help">Rides show up on Strava as Virtual Rides. Demo rides are never uploaded. Older rides have an
          <b>Upload</b> button in the Ride log.</p>
        <div class="sv-actions"><button id="svOff" class="mini">Disconnect</button></div>
      </div>
    </div>
  </div>
</main>

<div class="authwrap" id="auth" hidden>
  <form class="card authcard" id="authForm">
    <div class="brand"><i></i>PIXELPEDAL</div>
    <p class="sub" id="authSub">Sign in to keep your rides and world position in your account, on any computer.</p>
    <input type="email" id="authEmail" required autocomplete="email" placeholder="Email">
    <input type="password" id="authPass" required minlength="6" autocomplete="current-password" placeholder="Password">
    <div class="authmsg" id="authMsg"></div>
    <button type="submit" class="primary" id="authSubmit">Sign in</button>
    <button type="button" class="linkbtn" id="authSwitch">No account yet? Create one</button>
    <button type="button" class="linkbtn" id="authOffline">Ride without an account (saved in this browser)</button>
  </form>
</div>

<div id="toast"></div>

<div id="cardModal" hidden>
  <div class="card">
    <div class="panelhead"><span class="label">Ride card</span><button id="cardClose" class="mini">Close</button></div>
    <img id="cardImg" alt="Ride card">
    <div class="sv-actions">
      <button id="cardSave" class="primary">Download PNG</button>
      <button id="cardCopy">Copy image</button>
      <button id="cardStrava" class="strava" hidden>Open on Strava</button>
    </div>
    <div id="cardHint"></div>
  </div>
</div>
`;
