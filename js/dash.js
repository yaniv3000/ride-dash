// Speedometer page: a landscape dashboard.
(() => {
  const $ = (id) => document.getElementById(id);
  const SVG = 'http://www.w3.org/2000/svg';
  const TAPE_HEIGHT = 46;
  const PX_PER_DEGREE = 3.1;

  let recording = false;
  let fix = null;          // latest GPS reading
  let place = null;        // latest known position, for weather
  let ride = null;         // latest saved totals
  let gpsProblem = '';     // cleared by the next good reading
  let notice = '';         // times out on its own
  const dismissed = new Set();
  let coarseSince = 0;
  let holdTimer = null;
  let flashTimer = null;
  let sunsetDrawnAt = 0;

  // ---------- Compass strip ----------

  let tapeAngle = 0;   // what's drawn; unbounded so it never spins the long way
  let tapeTarget = 0;
  let tapeFrame = null;
  let tapeStrip = null;
  let tapeWidth = 400;

  function svgEl(name, attrs, text) {
    const el = document.createElementNS(SVG, name);
    for (const key in attrs) el.setAttribute(key, attrs[key]);
    if (text != null) el.textContent = text;
    return el;
  }

  function buildTape() {
    const names = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
    tapeStrip = svgEl('g', {});
    // Wider than one turn on both sides, so there's never an empty end.
    for (let deg = -180; deg <= 540; deg += 5) {
      const x = deg * PX_PER_DEGREE;
      const turn = ((deg % 360) + 360) % 360;
      if (turn % 45 === 0) {
        const kind = 'tape-label' + (turn % 90 === 0 ? ' main' : '') + (turn === 0 ? ' north' : '');
        tapeStrip.appendChild(svgEl('text', { x, y: 25, class: kind }, names[turn / 45]));
        tapeStrip.appendChild(svgEl('line', { x1: x, x2: x, y1: 31, y2: TAPE_HEIGHT, class: 'tick major' }));
      } else {
        const tall = turn % 15 === 0;
        tapeStrip.appendChild(svgEl('line', { x1: x, x2: x, y1: tall ? 33 : 39, y2: TAPE_HEIGHT, class: 'tick' }));
      }
    }
    $('tape').appendChild(tapeStrip);
    new ResizeObserver(sizeTape).observe($('tape'));
    sizeTape();
  }

  function sizeTape() {
    const box = $('tape').getBoundingClientRect();
    if (!box.height) return;
    tapeWidth = TAPE_HEIGHT * box.width / box.height;
    $('tape').setAttribute('viewBox', `0 0 ${tapeWidth} ${TAPE_HEIGHT}`);
    placeTape();
  }

  function placeTape() {
    const turn = ((tapeAngle % 360) + 360) % 360;
    tapeStrip.setAttribute('transform', `translate(${tapeWidth / 2 - turn * PX_PER_DEGREE} 0)`);
  }

  function turnTape(heading) {
    tapeTarget += (((heading - tapeTarget) % 360) + 540) % 360 - 180;
    if (document.hidden || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      tapeAngle = tapeTarget;
      placeTape();
      return;
    }
    if (tapeFrame) return;
    const glide = () => {
      const left = tapeTarget - tapeAngle;
      tapeAngle = Math.abs(left) < 0.3 ? tapeTarget : tapeAngle + left * 0.16;
      placeTape();
      tapeFrame = tapeAngle === tapeTarget ? null : requestAnimationFrame(glide);
    };
    tapeFrame = requestAnimationFrame(glide);
  }

  // ---------- Analog dial ----------

  const DIAL_START = -135; // degrees from straight up, at zero
  const DIAL_SWEEP = 270;

  function buildDial() {
    const max = RD.units.get().dialMax;
    const at = (radius, value) => {
      const a = (DIAL_START + DIAL_SWEEP * value / max) * Math.PI / 180;
      return [200 + radius * Math.sin(a), 200 - radius * Math.cos(a)];
    };
    const marks = [];
    for (let value = 0; value <= max; value++) {
      const major = value % 10 === 0;
      const middle = value % 5 === 0;
      const [x1, y1] = at(major ? 162 : middle ? 167 : 173, value);
      const [x2, y2] = at(180, value);
      marks.push(svgEl('line', { x1, y1, x2, y2, class: 'dial-tick' + (major ? ' major' : '') }));
      if (major) {
        const [x, y] = at(136, value);
        marks.push(svgEl('text', { x, y, class: 'dial-number' }, String(value)));
      }
    }
    $('marks').replaceChildren(...marks);
  }
  // ---------- Drawing ----------

  function fixAge() {
    return recorder.lastFixAt ? Date.now() - recorder.lastFixAt : Infinity;
  }

  // A reading is stale when GPS goes quiet. iPhones can pause updates while
  // parked, so a stopped bike gets longer before we call it lost.
  function isStale() {
    if (!recorder.running || !fix) return false;
    return fixAge() > (fix.speed > 1.5 ? 5000 : 30000);
  }

  function drawSpeed() {
    const u = RD.units.get();
    const stale = isStale();
    const speed = !recorder.running || !fix ? 0 : stale ? null : fix.speed;
    $('speed').textContent = RD.fmt.speed(speed, u);
    $('unit').textContent = u.speedLabel.toUpperCase();
    const portion = speed == null ? 0 : Math.min(1, speed * u.speed / u.dialMax);
    $('needle').style.transform = `rotate(${DIAL_START + DIAL_SWEEP * portion}deg)`;
    $('cockpit').classList.toggle('stale', stale);
  }

  function drawHeading() {
    const heading = fix && fix.heading != null ? fix.heading : null;
    const held = !fix || fix.held || !recorder.running || isStale();
    $('cockpit').classList.toggle('held', held);
    if (heading == null) {
      $('cardinal').textContent = '––';
      $('degrees').textContent = '---°';
      return;
    }
    turnTape(heading);
    $('cardinal').textContent = RD.geo.cardinal(heading);
    $('degrees').textContent = String(Math.round(heading) % 360).padStart(3, '0') + '°';
  }

  // Latitude and longitude, dimmed when the position isn't live.
  function drawPosition() {
    const text = (value, positive, negative) => `${Math.abs(value).toFixed(5)}° ${value < 0 ? negative : positive}`;
    $('lat').textContent = place ? text(place.lat, 'N', 'S') : '--';
    $('lon').textContent = place ? text(place.lon, 'E', 'W') : '--';
    $('coords').classList.toggle('old', !recorder.running || !fix || isStale());
  }

  function totalTime() {
    return !ride || !ride.count ? 0 : (recording ? Date.now() : ride.lastT) - ride.startedAt;
  }

  // Where Distance and Time were last reset. Only the readout changes, never the
  // saved ride. Kept with the ride's id so it survives a reload.
  function tripResets() {
    try {
      const saved = JSON.parse(RD.prefs.get('trip', 'null'));
      if (saved && ride && saved.id === ride.id) return saved;
    } catch (e) { /* ignore a damaged value */ }
    return { id: ride ? ride.id : null, distance: 0, time: 0 };
  }

  function resetReading(which) {
    if (!ride) return;
    const since = tripResets();
    since[which] = which === 'distance' ? ride.distance : totalTime();
    RD.prefs.set('trip', JSON.stringify(since));
    drawTrip();
  }

  function holdToReset(tile) {
    let timer = null;
    const cancel = () => { clearTimeout(timer); timer = null; tile.classList.remove('holding'); };
    const start = () => {
      if (timer) return;
      tile.classList.add('holding');
      timer = setTimeout(() => { cancel(); resetReading(tile.dataset.reset); }, 1200);
    };
    tile.addEventListener('pointerdown', start);
    ['pointerup', 'pointercancel', 'pointerleave', 'blur', 'keyup'].forEach((type) => tile.addEventListener(type, cancel));
    tile.addEventListener('contextmenu', (e) => e.preventDefault());
    tile.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) { e.preventDefault(); start(); }
    });
  }

  function drawTrip() {
    const u = RD.units.get();
    const total = ride ? ride.distance : 0;
    const since = tripResets();
    const distance = Math.max(0, total - since.distance);
    const elapsed = Math.max(0, totalTime() - since.time);
    // Average and top speed always cover the whole ride.
    const average = ride && ride.movingMs > 5000 ? total / (ride.movingMs / 1000) : 0;
    $('tDist').textContent = RD.fmt.distance(distance, u);
    $('tDistU').textContent = u.distLabel;
    $('tTime').textContent = RD.fmt.duration(elapsed);
    $('tAvg').textContent = RD.fmt.speed(average, u);
    $('tMax').textContent = RD.fmt.speed(ride ? ride.maxSpeed : 0, u);
    $('tAvgU').textContent = u.speedLabel;
    $('tMaxU').textContent = u.speedLabel;
  }

  function drawStatus() {
    const u = RD.units.get();
    let state = 'off';
    let text = 'GPS off';
    if (recorder.running) {
      const within = () => '±' + Math.round(fix.acc * u.elev) + ' ' + u.elevLabel;
      if (!fix) { state = 'searching'; text = 'Finding GPS'; }
      else if (isStale()) { state = 'lost'; text = 'GPS lost'; }
      else if (fix.acc > RD.track.LIMITS.maxAccuracy) { state = 'weak'; text = 'Weak ' + within(); }
      else { state = 'good'; text = (recording ? 'REC ' : 'GPS ') + within(); }
    }
    $('gps').dataset.state = state;
    $('gpsText').textContent = text;
  }

  function drawBanner() {
    let text = gpsProblem || notice;
    const isError = Boolean(gpsProblem);
    if (!text && recorder.running) {
      if (coarseSince && Date.now() - coarseSince > 10000) {
        text = 'Only a rough location is coming through. Turn on Precise Location in Settings → Privacy & Security → Location Services → Safari Websites.';
      } else if (recorder.wakeStatus === 'unavailable') {
        text = 'The screen may go to sleep. Turn off Low Power Mode, or set Auto-Lock to Never for this ride.';
      }
    }
    if (dismissed.has(text)) text = '';
    const banner = $('banner');
    if (banner.textContent !== text) banner.textContent = text;
    banner.className = 'banner' + (isError ? ' error' : '');
    banner.hidden = !text;
  }

  // ---------- Weather ----------

  const weather = RD.weather.create(() => drawWeather());

  function drawWeather() {
    const u = RD.units.get();
    const now = Date.now();
    const { data: w, old, busy, failed } = weather.status();
    $('weather').classList.toggle('old', Boolean(w) && old);
    $('wRows').hidden = !w;
    if (!w) {
      $('wIcon').innerHTML = RD.weather.describe(2, true).svg;
      $('wTemp').textContent = '--°';
      $('wCond').textContent = busy ? 'Getting weather…' : failed ? 'No weather. Tap to retry.' : 'Tap for local weather';
      $('wWarn').hidden = true;
      $('wNote').textContent = 'Open-Meteo.com';
      return;
    }
    const sky = RD.weather.describe(w.code, w.isDay);
    const wind = (ms) => `${Math.round(ms * u.speed)} ${u.speedLabel}`;
    const degrees = (c) => Math.round(u.temp(c)) + '°';
    // The drawings are fixed markup from weather.js, never text from the service.
    if ($('wIcon').dataset.sky !== sky.kind + w.isDay) {
      $('wIcon').dataset.sky = sky.kind + w.isDay;
      $('wIcon').innerHTML = sky.svg;
    }
    $('wTemp').textContent = degrees(w.tempC) + u.tempLabel.slice(1);
    $('wCond').textContent = sky.text;
    $('wFeels').textContent = degrees(w.feelsC);
    $('wWind').textContent = `${RD.geo.cardinal(w.windFrom)} ${wind(w.windMs)}`;
    $('wGust').textContent = wind(w.gustMs);
    const chance = RD.weather.rainChance(w, now);
    $('wRain').textContent = chance == null ? '--' : chance + '%';
    const warning = RD.weather.warning(w, now);
    $('wWarn').textContent = warning || '';
    $('wWarn').hidden = !warning;
    const minutes = Math.round((now - w.fetchedAt) / 60000);
    const age = minutes < 2 ? 'now' : minutes < 90 ? minutes + ' min ago' : Math.round(minutes / 60) + ' hr ago';
    $('wNote').textContent = `${busy ? 'Updating' : failed ? 'Offline, from ' + age : 'Updated ' + age} · Open-Meteo.com`;
  }

  // Worked out on the phone, so it shows even when the weather can't be fetched.
  function drawSunset() {
    const now = Date.now();
    const at = RideTheme.nextSunset(now, place);
    sunsetDrawnAt = now;
    if (!at) {
      $('sunsetTime').textContent = '--:--';
      $('sunsetWhen').textContent = RideTheme.hasPlace() ? 'none soon' : 'needs location';
      $('sunset').classList.remove('soon');
      return;
    }
    const minutes = Math.max(0, Math.round((at - now) / 60000));
    const tomorrow = new Date(at).toDateString() !== new Date(now).toDateString();
    const wait = minutes < 60 ? `in ${minutes} min` : `in ${Math.floor(minutes / 60)}h ${minutes % 60}m`;
    $('sunsetTime').textContent = RD.fmt.clock(at);
    $('sunsetWhen').textContent = tomorrow ? 'tomorrow' : wait;
    $('sunset').classList.toggle('soon', minutes <= 60);
  }

  function usePlace(lat, lon, force) {
    const first = !place;
    place = { lat, lon };
    drawPosition();
    RideTheme.updatePlace(lat, lon);
    if (first || Date.now() - sunsetDrawnAt > 30000) drawSunset();
    weather.update(lat, lon, force);
  }

  // Gets one rough position so the weather can show before a ride starts.
  function lookUpWeather(asked) {
    if (!('geolocation' in navigator) || !window.isSecureContext) return;
    navigator.geolocation.getCurrentPosition(
      (p) => usePlace(p.coords.latitude, p.coords.longitude, asked),
      (err) => {
        if (!asked) return;
        flash(err.code === 1 ? 'Weather needs location access. Tap Setup for how to allow it.' : 'Couldn’t get a location for the weather yet.', 8000);
      },
      { enableHighAccuracy: false, maximumAge: 600000, timeout: 15000 }
    );
  }

  function drawClock() { $('clock').textContent = RD.fmt.clock(Date.now()).replace(/\s?[AP]\.?M\.?$/i, ''); }

  function drawAll() {
    drawPosition();
    drawClock();
    drawSpeed();
    drawHeading();
    drawTrip();
    drawStatus();
    drawBanner();
  }

  function flash(message, ms = 7000) {
    notice = message;
    dismissed.delete(message);
    drawBanner();
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { notice = ''; drawBanner(); }, ms);
  }

  function setRecording(on) {
    recording = on;
    $('startBtn').hidden = on;
    $('endBtn').hidden = !on;
  }

  // ---------- GPS events ----------

  const recorder = RD.createRecorder({
    fix(reading) {
      fix = reading;
      if (reading.acc > 500) coarseSince = coarseSince || Date.now();
      else coarseSince = 0;
      gpsProblem = '';
      drawSpeed();
      drawHeading();
      drawStatus();
      drawBanner();
      usePlace(reading.lat, reading.lon, false);
    },
    ride(updated) { ride = updated; drawTrip(); },
    wake() { setTimeout(drawBanner, 0); },
    returned() { flash('GPS pauses while this page is off screen. Anything you rode then shows as a gap on the map.', 9000); },
    gpsError(error) {
      if (error.code === 1) {
        setRecording(false);
        fix = null;
        gpsProblem = 'Location is blocked for this page. Tap Setup for how to allow it, then tap Start ride again.';
        dismissed.delete(gpsProblem);
      } else if (error.code === 2) {
        gpsProblem = 'No location yet. Check that Location Services is on and the phone can see the sky.';
      } else if (!fix) {
        gpsProblem = 'Still looking for GPS. This is quicker outdoors.';
      }
      drawAll();
    },
    storageError() { flash('Couldn’t save the last GPS point. Free up storage on this device.', 8000); },
    endedElsewhere(finished) {
      setRecording(false);
      ride = finished;
      fix = null;
      drawAll();
    }
  });

  // ---------- Controls ----------

  function resumeRide(open) {
    ride = open;
    recorder.resume(open);
    setRecording(true);
    drawAll();
  }

  async function startRide() {
    gpsProblem = '';
    dismissed.clear();
    if (!('geolocation' in navigator)) { gpsProblem = 'This browser doesn’t offer location.'; drawBanner(); return; }
    if (!window.isSecureContext) { gpsProblem = 'Location only works over https. Open this page from its https address.'; drawBanner(); return; }
    $('startBtn').disabled = true;
    fix = null;
    ride = null;
    try {
      // A ride can be left open, for example if location was refused partway.
      // Carry on with a recent one; save any older one before starting afresh.
      let carryOn = null;
      for (const open of (await RD.store.listRides()).filter((r) => r.status === 'recording')) {
        if (!carryOn && Date.now() - (open.lastT || open.createdAt) < RD.RESUME_WINDOW_MS) carryOn = open;
        else await RD.store.finishRide(open.id);
      }
      if (carryOn) { ride = carryOn; recorder.resume(carryOn); }
      else ride = await recorder.startRide();
    } catch (err) {
      recorder.liveOnly();
      flash('This browser won’t save data (a private window does this), so speed and compass work but the ride isn’t recorded.', 12000);
    }
    setRecording(true);
    $('startBtn').disabled = false;
    drawAll();
  }

  async function endRide() {
    let finished = null;
    try {
      finished = await recorder.endRide();
    } catch (err) {
      setRecording(false);
      fix = null;
      drawAll();
      flash('Couldn’t close the ride just now. Its saved points are safe: reload this page to finish it.', 15000);
      return;
    }
    setRecording(false);
    fix = null;
    ride = finished;
    drawAll();
    if (finished) showSummary(finished);
    else flash('Nothing was saved: the ride had no GPS path yet.', 6000);
  }

  function showSummary(finished) {
    const u = RD.units.get();
    $('sDist').textContent = RD.fmt.distance(finished.distance, u);
    $('sDistU').textContent = u.distLabel;
    $('sTime').textContent = RD.fmt.duration(finished.lastT - finished.startedAt);
    $('sAvg').textContent = RD.fmt.speed(finished.movingMs > 5000 ? finished.distance / (finished.movingMs / 1000) : 0, u);
    $('sMax').textContent = RD.fmt.speed(finished.maxSpeed, u);
    $('sAvgU').textContent = u.speedLabel;
    $('sMaxU').textContent = u.speedLabel;
    $('summaryMap').href = 'map.html?ride=' + encodeURIComponent(finished.id);
    $('summary').showModal();
  }

  // Ending takes a deliberate press and hold, so a stray tap or raindrop can't.
  function startHold() {
    if (holdTimer) return;
    $('endBtn').classList.add('holding');
    holdTimer = setTimeout(() => { cancelHold(); endRide(); }, 1200);
  }
  function cancelHold() {
    clearTimeout(holdTimer);
    holdTimer = null;
    $('endBtn').classList.remove('holding');
  }

  const endBtn = $('endBtn');
  endBtn.addEventListener('pointerdown', startHold);
  ['pointerup', 'pointercancel', 'pointerleave', 'blur'].forEach((type) => endBtn.addEventListener(type, cancelHold));
  endBtn.addEventListener('contextmenu', (e) => e.preventDefault());
  endBtn.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) { e.preventDefault(); startHold(); }
  });
  endBtn.addEventListener('keyup', cancelHold);

  document.querySelectorAll('[data-reset]').forEach(holdToReset);
  $('startBtn').addEventListener('click', startRide);
  $('summaryClose').addEventListener('click', () => $('summary').close());
  // A dialog jumps to its first button when it opens; start at the top instead.
  $('helpBtn').addEventListener('click', () => { $('help').showModal(); $('help').scrollTop = 0; });
  $('banner').addEventListener('click', () => { dismissed.add($('banner').textContent); drawBanner(); });
  $('weather').addEventListener('click', () => {
    if (place && recorder.running) weather.update(place.lat, place.lon, true);
    else lookUpWeather(true);
  });

  function labelButtons() {
    document.querySelectorAll('[data-mode]').forEach((button) =>
      button.setAttribute('aria-pressed', String(button.dataset.mode === RideTheme.mode())));
  }
  document.querySelectorAll('[data-mode]').forEach((button) => button.addEventListener('click', () => {
    RideTheme.set(button.dataset.mode);
    labelButtons();
  }));

  // ---------- Start up ----------

  async function restore() {
    let open;
    try {
      open = (await RD.store.listRides()).find((r) => r.status === 'recording');
    } catch (err) {
      return;
    }
    if (!open || recorder.running) return;
    if (Date.now() - (open.lastT || open.createdAt) < RD.RESUME_WINDOW_MS) { resumeRide(open); return; }
    if (open.count < 2) { await RD.store.finishRide(open.id); return; }
    const u = RD.units.get();
    $('unfinishedText').textContent =
      `The ride from ${RD.fmt.dateTime(open.startedAt)} (${RD.fmt.distance(open.distance, u)} ${u.distLabel}) was never ended.`;
    const dialog = $('unfinished');
    dialog.oncancel = (e) => e.preventDefault();
    $('unfinishedResume').onclick = () => { dialog.close(); resumeRide(open); };
    $('unfinishedSave').onclick = async () => {
      dialog.close();
      const finished = await RD.store.finishRide(open.id);
      if (finished) showSummary(finished);
    };
    dialog.showModal();
  }

  // Coming back with the browser's Back button can show an out-of-date page.
  window.addEventListener('pageshow', (e) => { if (e.persisted && !recorder.running) restore(); });

  // Keep the bold label right when the sun changes the mode.
  document.addEventListener('themechange', labelButtons);

  buildTape();
  buildDial();
  labelButtons();
  drawAll();
  drawWeather();
  drawSunset();
  restore();

  // If location is already allowed, show the weather without being asked.
  if (navigator.permissions && navigator.permissions.query) {
    navigator.permissions.query({ name: 'geolocation' })
      .then((p) => { if (p.state === 'granted') lookUpWeather(false); })
      .catch(() => {});
  }

  setInterval(() => { drawClock(); drawPosition(); drawSpeed(); drawHeading(); drawTrip(); drawStatus(); drawBanner(); }, 1000);
  const refreshWeather = () => {
    if (document.hidden) return;
    if (place) weather.update(place.lat, place.lon, false);
    drawWeather();
    drawSunset();
  };
  setInterval(refreshWeather, 30000);
  document.addEventListener('visibilitychange', refreshWeather);
})();
