// Ride map page: pick a ride, see it on the map, replay it.
(() => {
  const $ = (id) => document.getElementById(id);
  // Slow to fast. Lightness falls steadily, so the order reads without hue.
  const RAMP = ['#fdc527', '#f89540', '#de5f65', '#b73289', '#6f0a9e'];
  const OSM = {
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    options: { maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors' }
  };
  const BASEMAPS = {
    street: OSM,
    dark: { url: OSM.url, options: Object.assign({ className: 'tiles-dark' }, OSM.options) },
    satellite: {
      url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      options: { maxZoom: 19, attribution: 'Imagery &copy; Esri, Maxar, Earthstar Geographics' }
    }
  };

  let rides = [];
  let current = null;     // { ride, points, isSample }
  let cursorT = 0;
  let playing = false;
  let frame = null;
  let follow = true;
  let map = null;
  let tileLayer = null;
  let trackLayer = null;
  let rider = null;
  let liveTimer = null;
  let stickToLatest = false;
  let toastTimer = null;
  let selectCount = 0;

  const speedChart = RD.createChart($('speedChart'), {
    colorVar: '--chart-speed', fromZero: true, onScrub: scrubTo,
    format: (v, ms) => `${Math.round(v)} ${RD.units.get().speedLabel} · ${RD.fmt.duration(ms)}`
  });
  const elevChart = RD.createChart($('elevChart'), {
    colorVar: '--chart-elev', fromZero: false, onScrub: scrubTo,
    format: (v) => `${Math.round(v).toLocaleString()} ${RD.units.get().elevLabel}`
  });

  function toast(message, ms = 5000) {
    $('toast').textContent = message;
    $('toast').hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, ms);
  }

  function node(tag, props, children) {
    const el = Object.assign(document.createElement(tag), props);
    if (children) el.append(...children);
    return el;
  }

  // ---------- Map setup ----------

  const chosenBasemap = () => RD.prefs.get('basemap', document.documentElement.dataset.theme === 'night' ? 'dark' : 'street');

  function setBasemap(name) {
    const key = BASEMAPS[name] ? name : 'street';
    document.querySelectorAll('[data-map]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.map === key)));
    if (!map) return;
    if (tileLayer) tileLayer.remove();
    tileLayer = L.tileLayer(BASEMAPS[key].url, BASEMAPS[key].options).addTo(map);
    if (current) drawTrack(false);
  }

  function setupMap() {
    if (!window.L) {
      $('map').textContent = '';
      toast('The map didn’t load. Check your connection and reload. Your rides are safe.', 12000);
      return;
    }
    map = L.map('map', { zoomControl: false, preferCanvas: true, zoomSnap: 0.25 }).setView([25, 0], 2);
    L.control.zoom({ position: 'bottomright' }).addTo(map);
    trackLayer = L.layerGroup().addTo(map);
    setBasemap(chosenBasemap());
    new ResizeObserver(() => map.invalidateSize({ pan: false })).observe($('map'));

    // Pointing at (or tapping) the path moves the replay marker there.
    let pending = null;
    const pick = (e, reach) => {
      if (!current || playing) return;
      let best = null;
      let bestDistance = reach * reach;
      for (const p of current.points) {
        const at = map.latLngToContainerPoint([p.lat, p.lon]);
        const d = (at.x - e.containerPoint.x) ** 2 + (at.y - e.containerPoint.y) ** 2;
        if (d < bestDistance) { best = p; bestDistance = d; }
      }
      if (best) { cursorT = best.t; drawCursor(); }
    };
    map.on('mousemove', (e) => {
      if (pending) cancelAnimationFrame(pending);
      pending = requestAnimationFrame(() => pick(e, 16));
    });
    map.on('click', (e) => pick(e, 30));
  }

  // ---------- Ride data helpers ----------

  // Direction to show at each point; keeps the last one while stopped.
  function addHeadings(points, from = 0) {
    for (let i = from; i < points.length; i++) {
      const p = points[i];
      const prev = points[i - 1];
      let heading = prev ? prev.shownHeading : null;
      if (p.v > RD.track.LIMITS.headingSpeed) {
        if (p.h != null) heading = p.h;
        else if (prev && prev.seg === p.seg && RD.geo.distance(prev, p) > 5) heading = RD.geo.bearing(prev, p);
      }
      p.shownHeading = heading;
    }
  }

  function indexAt(points, t) {
    let low = 0;
    let high = points.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (points[mid].t <= t) low = mid;
      else high = mid - 1;
    }
    return low;
  }

  // Where the bike was at time t, filling in between saved points.
  function sampleAt(t) {
    const points = current.points;
    const i = indexAt(points, t);
    const a = points[i];
    const b = points[i + 1];
    if (!b || t <= a.t || b.seg !== a.seg) return a;
    if (b.t - a.t > 20000 && a.v === 0) return a;
    const f = (t - a.t) / (b.t - a.t);
    const mix = (x, y) => (x == null || y == null ? x : x + (y - x) * f);
    return {
      t, seg: a.seg,
      lat: mix(a.lat, b.lat), lon: mix(a.lon, b.lon),
      v: mix(a.v, b.v), alt: mix(a.alt, b.alt), dist: mix(a.dist, b.dist),
      shownHeading: b.v > RD.track.LIMITS.headingSpeed ? b.shownHeading : a.shownHeading
    };
  }

  // Total climb, smoothed so that jittery GPS altitude doesn't inflate it.
  function climbOf(points) {
    const alts = points.filter((p) => p.alt != null).map((p) => p.alt);
    if (alts.length < 10) return null;
    let climb = 0;
    let reference = null;
    for (let i = 0; i < alts.length; i++) {
      let sum = 0;
      let n = 0;
      for (let j = Math.max(0, i - 5); j <= Math.min(alts.length - 1, i + 5); j++) { sum += alts[j]; n++; }
      const a = sum / n;
      if (reference == null || a < reference - 4) reference = a;
      else if (a > reference + 4) { climb += a - reference; reference = a; }
    }
    return climb;
  }

  function splitsOf(points, length) {
    const splits = [];
    let from = { t: points[0].t, mt: points[0].mt, dist: 0 };
    let top = 0;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1];
      const b = points[i];
      top = Math.max(top, b.v || 0);
      while (b.dist >= (splits.length + 1) * length) {
        const mark = (splits.length + 1) * length;
        const f = b.dist > a.dist ? (mark - a.dist) / (b.dist - a.dist) : 1;
        const to = { t: a.t + (b.t - a.t) * f, mt: a.mt + (b.mt - a.mt) * f, dist: mark };
        splits.push({ label: String(splits.length + 1), from, to, top });
        from = to;
        top = b.v || 0;
      }
    }
    const last = points[points.length - 1];
    if (last.dist - from.dist > length * 0.05) {
      const extra = (last.dist - from.dist) / length;
      splits.push({ label: '+' + extra.toFixed(1), from, to: { t: last.t, mt: last.mt, dist: last.dist }, top });
    }
    return splits;
  }

  // ---------- Drawing ----------

  function drawList() {
    const u = RD.units.get();
    const entries = current && current.isSample ? [current.ride, ...rides] : rides;
    $('rideList').replaceChildren(...entries.map((ride) => {
      const selected = current && current.ride.id === ride.id;
      const state = ride.status === 'recording'
        ? (recorder.ride && recorder.ride.id === ride.id ? 'Recording · ' : 'Not ended · ')
        : '';
      const syncNote = !RD.sync.connected() || ride.status !== 'done' || ride.id === 'sample' ? ''
        : RD.sync.isSynced(ride.startedAt) ? 'Synced · ' : 'Waiting to sync · ';
      const button = node('button', { type: 'button', className: 'ride-card' }, [
        node('strong', { textContent: RD.fmt.rideName(ride) }),
        node('span', {}, [
          node('em', { textContent: state }),
          document.createTextNode(syncNote),
          document.createTextNode(`${RD.fmt.distance(ride.distance, u)} ${u.distLabel} · ${RD.fmt.duration((ride.lastT || ride.startedAt) - ride.startedAt)} · top ${RD.fmt.speed(ride.maxSpeed, u)} ${u.speedLabel}`)
        ])
      ]);
      button.setAttribute('aria-current', String(Boolean(selected)));
      button.addEventListener('click', () => select(ride.id));
      return node('li', {}, [button]);
    }));
    $('backupBtn').disabled = rides.length === 0;
  }

  function drawSummary() {
    const u = RD.units.get();
    const { ride, points, isSample } = current;
    const lastT = points[points.length - 1].t;
    const climb = climbOf(points);
    $('rideTitle').textContent = RD.fmt.rideName(ride);
    $('rideSub').textContent = `${RD.fmt.dateTime(ride.startedAt)} to ${RD.fmt.clock(lastT)}`;
    $('mDist').textContent = RD.fmt.distance(ride.distance, u);
    $('mDistU').textContent = u.distLabel;
    $('mMax').textContent = RD.fmt.speed(ride.maxSpeed, u);
    $('mAvg').textContent = RD.fmt.speed(ride.movingMs > 5000 ? ride.distance / (ride.movingMs / 1000) : 0, u);
    $('mMaxU').textContent = u.speedLabel;
    $('mAvgU').textContent = u.speedLabel;
    $('mTime').textContent = RD.fmt.duration(lastT - ride.startedAt);
    $('mMoving').textContent = RD.fmt.duration(ride.movingMs);
    $('mClimb').textContent = climb == null ? '--' : Math.round(climb * u.elev).toLocaleString();
    $('mClimbU').textContent = climb == null ? '' : u.elevLabel;

    const live = Boolean(recorder.ride && recorder.ride.id === ride.id);
    $('renameBtn').hidden = isSample || live;
    $('deleteBtn').hidden = isSample || live;
    $('sendBtn').hidden = isSample;
    $('finishBtn').hidden = ride.status !== 'recording' || live;
  }

  function drawSplits() {
    drawMore();
    drawStops();
    const u = RD.units.get();
    const length = 1 / u.dist;
    $('splitsTitle').textContent = 'Mile splits';
    const splits = splitsOf(current.points, length);
    $('splitRows').replaceChildren(...splits.map((s) => {
      const moving = s.to.mt - s.from.mt;
      const average = moving > 0 ? (s.to.dist - s.from.dist) / (moving / 1000) : 0;
      const show = () => {
        pause();
        cursorT = s.from.t;
        drawCursor();
        window.scrollTo(0, 0);
        if (!map) return;
        const part = current.points.filter((p) => p.t >= s.from.t && p.t <= s.to.t);
        if (part.length > 1) map.fitBounds(part.map((p) => [p.lat, p.lon]), { padding: [50, 50], maxZoom: 16 });
      };
      const row = node('tr', {}, [
        node('td', {}, [node('button', { type: 'button', textContent: s.label, title: 'Show this split on the map' })]),
        node('td', { textContent: RD.fmt.duration(moving) }),
        node('td', { textContent: RD.fmt.speed(average, u) }),
        node('td', { textContent: RD.fmt.speed(s.top, u) })
      ]);
      row.addEventListener('click', show);
      return row;
    }));
  }

  function drawStops() {
    const u = RD.units.get();
    const stops = RD.track.stopsOf(current.points);
    const total = stops.reduce((sum, s) => sum + s.ms, 0);
    $('stopCount').textContent = String(stops.length);
    $('stopTotal').textContent = RD.fmt.duration(total);
    $('stopLongest').textContent = RD.fmt.duration(Math.max(0, ...stops.map((s) => s.ms)));
    $('stopList').replaceChildren(...stops.map((s, n) => {
      const button = node('button', { type: 'button', className: 'stop-row', title: 'Show this stop on the map' }, [
        node('span', { className: 'stop-number', textContent: String(n + 1) }),
        node('span', { className: 'stop-text' }, [
          node('strong', { textContent: `${RD.fmt.duration(s.ms)} stopped` }),
          node('span', { textContent: `${RD.fmt.clock(s.from)} to ${RD.fmt.clock(s.to)} · mile ${(s.dist * u.dist).toFixed(1)}` }),
          node('span', { textContent: coordinates(s) })
        ])
      ]);
      button.addEventListener('click', () => {
        pause();
        cursorT = s.from;
        drawCursor();
        if (!map) return;
        map.setView([s.lat, s.lon], 16);
        window.scrollTo(0, 0);
      });
      return node('li', {}, [button]);
    }));
  }

  const coordinates = (s) =>
    `${Math.abs(s.lat).toFixed(5)}° ${s.lat < 0 ? 'S' : 'N'}, ${Math.abs(s.lon).toFixed(5)}° ${s.lon < 0 ? 'W' : 'E'}`;

  // Starting figures; whatever you type instead is remembered on this device.
  const FUEL = {
    mpg: { id: 'fuelMpg', key: 'fuel-mpg', start: 60, min: 20, max: 150 },
    price: { id: 'fuelPrice', key: 'fuel-price', start: 3.53, min: 0.5, max: 15 }
  };
  const fuelValue = (f) => {
    const n = Number(RD.prefs.get(f.key, ''));
    return n >= f.min && n <= f.max ? n : f.start;
  };

  function drawFuel() {
    if (!current) return;
    const mpg = fuelValue(FUEL.mpg);
    const price = fuelValue(FUEL.price);
    const miles = current.ride.distance * RD.units.get().dist;
    const gallons = miles / mpg;
    $('fuelGallons').textContent = gallons.toFixed(2);
    $('fuelCost').textContent = '$' + (gallons * price).toFixed(2);
    $('fuelPerMile').textContent = (price / mpg * 100).toFixed(1) + '\u00A2';
    for (const f of Object.values(FUEL)) {
      // Don't rewrite a box while it's being typed in.
      if (document.activeElement !== $(f.id)) {
        $(f.id).value = f === FUEL.price ? fuelValue(f).toFixed(2) : String(fuelValue(f));
      }
    }
  }

  function wireFuel() {
    for (const f of Object.values(FUEL)) {
      $(f.id).addEventListener('input', () => {
        const n = Number($(f.id).value);
        if (n >= f.min && n <= f.max) { RD.prefs.set(f.key, String(n)); drawFuel(); }
      });
      // Finishing with a blank or impossible number puts back the last good one,
      // even if the box still has the cursor.
      const restore = () => { $(f.id).value = f === FUEL.price ? fuelValue(f).toFixed(2) : String(fuelValue(f)); };
      $(f.id).addEventListener('change', restore);
      $(f.id).addEventListener('blur', restore);
    }
  }

  function drawMore() {
    drawFuel();
    const u = RD.units.get();
    const { ride, points } = current;
    const first = points[0];
    const lastT = points[points.length - 1].t;
    const total = lastT - ride.startedAt;
    const dist = (metres) => (metres * u.dist).toFixed(1);
    const height = (metres) => Math.round(metres * u.elev).toLocaleString();
    const alts = points.filter((p) => p.alt != null).map((p) => p.alt);
    const descent = climbOf(points.map((p) => ({ alt: p.alt == null ? null : -p.alt })));
    let farthest = 0;
    for (const p of points) farthest = Math.max(farthest, RD.geo.distance(first, p));
    // Fastest full mile, judged on the time spent moving.
    const miles = splitsOf(points, 1 / u.dist).filter((s) => !s.label.startsWith('+') && s.to.mt > s.from.mt);
    const best = miles.reduce((a, s) => (!a || s.to.mt - s.from.mt < a.to.mt - a.from.mt ? s : a), null);

    const stats = [
      ['Started', RD.fmt.clock(ride.startedAt)],
      [ride.status === 'recording' ? 'Latest' : 'Finished', RD.fmt.clock(lastT)],
      ['Not moving', RD.fmt.duration(Math.max(0, total - ride.movingMs))],
      ['Time moving', total > 0 ? String(Math.min(100, Math.round(ride.movingMs / total * 100))) : '--', total > 0 ? '%' : ''],
      ['Overall avg', RD.fmt.speed(total > 0 ? ride.distance / (total / 1000) : 0, u), u.speedLabel],
      ['Fastest mile', best ? RD.fmt.duration(best.to.mt - best.from.mt) : '--', best ? 'mile ' + best.label : ''],
      ['From start, max', dist(farthest), u.distLabel],
      ['Highest point', alts.length ? height(alts.reduce((a, b) => Math.max(a, b))) : '--', alts.length ? u.elevLabel : ''],
      ['Lowest point', alts.length ? height(alts.reduce((a, b) => Math.min(a, b))) : '--', alts.length ? u.elevLabel : ''],
      ['Descent', descent == null ? '--' : height(descent), descent == null ? '' : u.elevLabel],
      ['GPS gaps', String(points[points.length - 1].seg)],
      ['GPS points', points.length.toLocaleString()]
    ];
    $('moreTiles').replaceChildren(...stats.map(([label, value, unit]) =>
      node('div', { className: 'tile' }, [
        node('dt', { textContent: label }),
        node('dd', { className: 'digits' }, [node('b', { textContent: value }), node('small', { textContent: unit || '' })])
      ])));

    // Moving time in each 10 mph band.
    const bands = new Array(9).fill(0);
    for (let i = 1; i < points.length; i++) {
      const moved = points[i].mt - points[i - 1].mt;
      if (moved > 0) bands[Math.min(8, Math.floor((points[i].v || 0) * u.speed / 10))] += moved;
    }
    const sum = bands.reduce((a, b) => a + b, 0);
    $('speedRows').replaceChildren(...bands.map((ms, i) => {
      const bar = node('i');
      bar.style.width = (sum ? ms / sum * 100 : 0) + '%';
      return node('li', {}, [
        node('span', { textContent: i === 8 ? '80+' : `${i * 10}–${i * 10 + 10}` }),
        node('span', { className: 'speed-track' }, [bar]),
        node('span', { textContent: `${RD.fmt.duration(ms)} · ${sum ? Math.round(ms / sum * 100) : 0}%` })
      ]);
    }));
  }

  function speedBands() {
    const u = RD.units.get();
    const top = current.ride.maxSpeed * u.speed;
    const step = [5, 10, 15, 20, 25, 30, 40, 50].find((s) => s * RAMP.length >= top) || 60;
    return { step, of: (v) => Math.min(RAMP.length - 1, Math.max(0, Math.floor((v || 0) * u.speed / step))) };
  }

  function drawLegend(bands) {
    const u = RD.units.get();
    const steps = RAMP.map((color, i) => {
      const swatch = node('i');
      swatch.style.background = color;
      return node('div', { className: 'legend-step' }, [swatch, node('span', { textContent: i * bands.step + (i === RAMP.length - 1 ? '+' : '') })]);
    });
    const parts = [
      node('div', { className: 'legend-title', textContent: `Speed (${u.speedLabel})` }),
      node('div', { className: 'legend-scale' }, steps)
    ];
    if (current.points[current.points.length - 1].seg > 0) {
      parts.push(node('div', { className: 'legend-gap' }, [node('i'), node('span', { textContent: 'GPS gap' })]));
    }
    $('legend').replaceChildren(...parts);
    $('legend').hidden = false;
  }

  function pinIcon(kind, text) {
    return L.divIcon({ className: '', html: `<div class="pin pin-${kind}" style="width:24px;height:24px">${text}</div>`, iconSize: [24, 24], iconAnchor: [12, 12] });
  }

  function drawTrack(fit) {
    const bands = speedBands();
    drawLegend(bands);
    if (!map) return;
    trackLayer.clearLayers();
    rider = null;
    const points = current.points;
    const onStreetMap = document.querySelector('[data-map="street"]').getAttribute('aria-pressed') === 'true';
    const casing = onStreetMap ? '#171717' : '#ffffff';
    const line = (latlngs, options) => L.polyline(latlngs, Object.assign({ interactive: false, lineJoin: 'round', lineCap: 'round' }, options)).addTo(trackLayer);

    const pieces = [];
    for (const p of points) {
      if (!pieces.length || pieces[pieces.length - 1][0].seg !== p.seg) pieces.push([]);
      pieces[pieces.length - 1].push(p);
    }
    pieces.forEach((piece, n) => {
      if (n) {
        const before = pieces[n - 1][pieces[n - 1].length - 1];
        line([[before.lat, before.lon], [piece[0].lat, piece[0].lon]], { color: onStreetMap ? '#4a4a4a' : '#e8e8e8', weight: 3, dashArray: '3 9' });
      }
      line(piece.map((p) => [p.lat, p.lon]), { color: casing, weight: 8, opacity: 0.85 });
    });

    // One line per run of same-coloured road. A single odd reading is smoothed out.
    for (const piece of pieces) {
      const raw = piece.map((p) => bands.of(p.v));
      const band = raw.map((b, i) => [raw[i - 1] ?? b, b, raw[i + 1] ?? b].sort((x, y) => x - y)[1]);
      let from = 0;
      for (let i = 2; i <= piece.length; i++) {
        if (i === piece.length || band[i] !== band[from + 1]) {
          line(piece.slice(from, i).map((p) => [p.lat, p.lon]), { color: RAMP[band[from + 1]], weight: 5 });
          from = i - 1;
        }
      }
    }

    const first = points[0];
    const last = points[points.length - 1];
    const marker = (p, kind, text, label) =>
      L.marker([p.lat, p.lon], { icon: pinIcon(kind, text), keyboard: false })
        .bindTooltip(label, { direction: 'top', offset: [0, -10] }).addTo(trackLayer);
    const finished = current.ride.status !== 'recording';
    if (finished && RD.geo.distance(first, last) < 120) {
      // A loop: one marker, or the finish would hide the start.
      marker(first, 'end', 'AB', `Start ${RD.fmt.clock(first.t)} · Finish ${RD.fmt.clock(last.t)}`);
    } else {
      marker(first, 'start', 'A', 'Start ' + RD.fmt.clock(first.t));
      if (finished) marker(last, 'end', 'B', 'Finish ' + RD.fmt.clock(last.t));
    }
    RD.track.stopsOf(points).forEach((s, n) =>
      marker(s, 'stop', String(n + 1), `Stop ${n + 1}: ${RD.fmt.duration(s.ms)}`));
    const fastest = fastestPoint();
    if (fastest) {
      const u = RD.units.get();
      marker(fastest, 'top', '★', `Top speed ${RD.fmt.speed(fastest.v, u)} ${u.speedLabel}`);
    }

    rider = L.marker([first.lat, first.lon], {
      icon: L.divIcon({
        className: '',
        html: '<div class="rider"><svg viewBox="0 0 32 32"><path d="M16 3 L27 28 L16 22 L5 28 Z"/><circle class="no-heading" cx="16" cy="16" r="8"/></svg></div>',
        iconSize: [34, 34], iconAnchor: [17, 17]
      }),
      zIndexOffset: 1000, interactive: false, keyboard: false
    }).addTo(trackLayer);

    if (fit) fitRide();
    placeRider(sampleAt(cursorT));
  }

  function fastestPoint() {
    let best = null;
    for (const p of current.points) {
      if ((p.acc == null || p.acc <= RD.track.LIMITS.goodAccuracy) && p.v > 0 && (!best || p.v > best.v)) best = p;
    }
    return best;
  }

  // Width covered by the buttons floating over the map (sideways phone only).
  function coveredRight() {
    const rail = document.querySelector('.controls > .nav-row');
    return rail && window.matchMedia('(orientation: landscape) and (max-height: 559px)').matches ? rail.offsetWidth : 0;
  }

  function fitRide() {
    if (!map || !current) return;
    map.invalidateSize({ pan: false });
    const wide = $('map').clientWidth > 700;
    map.fitBounds(current.points.map((p) => [p.lat, p.lon]), {
      paddingTopLeft: wide ? [240, 60] : [24, 24],
      paddingBottomRight: coveredRight() ? [coveredRight() + 20, 40] : wide ? [60, 50] : [24, 50],
      maxZoom: 16, animate: false
    });
  }

  function placeRider(s) {
    if (!rider) return;
    rider.setLatLng([s.lat, s.lon]);
    const el = rider.getElement();
    const body = el && el.querySelector('.rider');
    if (!body) return;
    body.classList.toggle('unknown', s.shownHeading == null);
    body.style.transform = `rotate(${s.shownHeading || 0}deg)`;
  }

  function chartSeries(points, value) {
    const series = [];
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      const y = value(p);
      if (y == null) continue;
      series.push({ t: p.t, y, seg: p.seg });
      // While parked, points are far apart: keep the line flat until moving off.
      const next = points[i + 1];
      if (next && next.seg === p.seg && p.v === 0 && next.t - p.t > 20000) series.push({ t: next.t - 1000, y, seg: p.seg });
    }
    return { points: series, t0: points[0].t, t1: points[points.length - 1].t };
  }

  function drawCharts() {
    const u = RD.units.get();
    $('speedCaption').textContent = `Speed (${u.speedLabel})`;
    $('elevCaption').textContent = `Elevation (${u.elevLabel})`;
    speedChart.setData(chartSeries(current.points, (p) => (p.v == null ? null : p.v * u.speed)));
    const elevation = chartSeries(current.points, (p) => (p.alt == null ? null : p.alt * u.elev));
    $('elevFigure').hidden = elevation.points.length < 2;
    elevChart.setData(elevation);
  }

  function drawCursor() {
    if (!current) return;
    const u = RD.units.get();
    const points = current.points;
    const t0 = points[0].t;
    const t1 = points[points.length - 1].t;
    cursorT = Math.min(t1, Math.max(t0, cursorT));
    const s = sampleAt(cursorT);

    $('rSpeed').textContent = RD.fmt.speed(s.v, u);
    $('rSpeedU').textContent = u.speedLabel;
    const heading = s.shownHeading;
    $('rHeading').textContent = heading == null ? '--' : `${RD.geo.cardinal(heading)} ${String(Math.round(heading) % 360).padStart(3, '0')}°`;
    $('rNeedle').style.transform = `rotate(${heading || 0}deg)`;
    $('rNeedle').style.visibility = heading == null ? 'hidden' : 'visible';
    $('rClock').textContent = RD.fmt.clock(cursorT, true);
    $('rDist').textContent = `${(s.dist * u.dist).toFixed(2)} ${u.distLabel} ridden`;
    $('rElev').textContent = s.alt == null ? '' : `Elevation ${Math.round(s.alt * u.elev).toLocaleString()} ${u.elevLabel}`;

    speedChart.setCursor(cursorT, s.v == null ? null : s.v * u.speed);
    elevChart.setCursor(cursorT, s.alt == null ? null : s.alt * u.elev);
    $('scrub').value = String(Math.round((cursorT - t0) / (t1 - t0 || 1) * 1000));
    const label = `${RD.fmt.duration(cursorT - t0)} / ${RD.fmt.duration(t1 - t0)}`;
    $('timeLabel').textContent = label;
    $('scrub').setAttribute('aria-valuetext', label);
    placeRider(s);
  }

  function keepRiderInView() {
    if (!map || !follow || !rider) return;
    const size = map.getSize();
    const at = map.latLngToContainerPoint(rider.getLatLng());
    // Move only when the marker is about to leave, so a whole-ride view stays put.
    const edge = 30;
    if (at.x < edge || at.x > size.x - edge - coveredRight() || at.y < edge || at.y > size.y - edge) {
      map.panTo(rider.getLatLng(), { animate: false });
    }
  }

  function showPanels(has) {
    $('summary').hidden = !has;
    $('dock').hidden = !has;
    $('readout').hidden = !has;
    $('empty').hidden = has;
    if (!has) $('legend').hidden = true;
  }

  function drawAll(fit) {
    drawList();
    if (!current) {
      showPanels(false);
      if (trackLayer) trackLayer.clearLayers();
      return;
    }
    showPanels(true);
    drawSummary();
    drawSplits();
    drawCharts();
    drawTrack(fit);
    drawCursor();
  }

  // ---------- Choosing a ride ----------

  async function select(id) {
    pause();
    const ticket = ++selectCount;
    let next = null;
    if (id === 'sample') {
      next = Object.assign(RD.sampleRide(), { isSample: true });
    } else {
      const ride = rides.find((r) => r.id === id);
      if (ride) {
        const points = await RD.store.getPoints(id);
        if (points.length) next = { ride, points, isSample: false };
      }
    }
    if (ticket !== selectCount) return; // a newer choice has been made
    current = next;
    if (current) {
      addHeadings(current.points);
      // A ride being recorded opens at the newest point, others at the start.
      const live = recorder.ride && recorder.ride.id === current.ride.id;
      cursorT = current.points[live ? current.points.length - 1 : 0].t;
      history.replaceState(null, '', '?ride=' + encodeURIComponent(current.ride.id));
    } else {
      history.replaceState(null, '', location.pathname);
    }
    drawAll(true);
    if (!current && rides.some((r) => r.id === id)) toast('This ride is waiting for its first GPS point.');
  }

  async function loadRides() {
    try {
      rides = await RD.store.listRides();
    } catch (err) {
      rides = [];
      $('emptyText').textContent = 'This browser isn’t saving data (private windows don’t). You can still look at the sample ride.';
    }
  }

  // ---------- Replay ----------

  function pause() {
    playing = false;
    cancelAnimationFrame(frame);
    $('playBtn').textContent = '▶ Replay';
  }

  function play() {
    if (!current) return;
    const points = current.points;
    const end = points[points.length - 1].t;
    if (cursorT >= end - 500) cursorT = points[0].t;
    playing = true;
    $('playBtn').textContent = '❚❚ Pause';
    let before = performance.now();
    const step = (now) => {
      if (!playing) return;
      cursorT += Math.min(100, Math.max(0, now - before)) * Number($('rate').value);
      before = now;
      // Jump over long stops and gaps so the replay keeps moving.
      const i = indexAt(points, cursorT);
      const a = points[i];
      const b = points[i + 1];
      if (b && b.t - a.t > 10000 && (a.v === 0 || b.seg !== a.seg)) cursorT = b.t;
      drawCursor();
      keepRiderInView();
      if (cursorT >= points[points.length - 1].t) { pause(); return; }
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
  }

  function scrubTo(t) {
    pause();
    cursorT = t;
    drawCursor();
    keepRiderInView();
  }

  // ---------- Files ----------

  async function importFiles(files) {
    let added = 0;
    let already = 0;
    let firstId = null;
    const problems = [];
    for (const file of files) {
      try {
        if (file.size > 40 * 1024 * 1024) throw new Error('That file is too big.');
        for (const entry of RD.gpx.parse(await file.text())) {
          const same = rides.find((r) => Math.abs(r.startedAt - entry.ride.startedAt) < 1000);
          if (same && (same.status === 'recording' || same.count >= entry.ride.count)) {
            already++;
            firstId = firstId || same.id;
            continue;
          }
          if (same) {
            entry.ride.id = same.id;
            entry.ride.name = entry.ride.name || same.name;
            entry.points.forEach((p) => { p.rideId = same.id; });
          }
          await RD.store.saveRide(entry.ride, entry.points);
          rides = await RD.store.listRides();
          added++;
          firstId = firstId || entry.ride.id;
        }
      } catch (err) {
        problems.push(`${file.name}: ${err.message}`);
      }
    }
    if (added) RD.store.persist();
    await loadRides();
    if (firstId) await select(firstId);
    const parts = [];
    if (added) parts.push(`Added ${added} ride${added > 1 ? 's' : ''}.`);
    if (already) parts.push(`${already} already here.`);
    toast(parts.concat(problems).join(' ') || 'No rides found.', problems.length ? 9000 : 4000);
  }

  const touchDevice = () => window.matchMedia('(pointer: coarse)').matches;
  const canShareFiles = () => {
    if (!touchDevice() || !navigator.canShare) return false;
    try { return navigator.canShare({ files: [new File(['x'], 'ride.gpx', { type: 'application/gpx+xml' })] }); }
    catch (e) { return false; }
  };

  // Phones get the share sheet; laptops get a normal download.
  async function deliver(xml, filename) {
    if (canShareFiles()) {
      try {
        await navigator.share({ files: [new File([xml], filename, { type: 'application/gpx+xml' })] });
        return;
      } catch (err) {
        if (err.name === 'AbortError') return;
      }
    }
    const url = URL.createObjectURL(new Blob([xml], { type: 'application/gpx+xml' }));
    const link = node('a', { href: url, download: filename });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // ---------- Live recording ----------

  function redrawLive() {
    liveTimer = null;
    if (!current || !recorder.ride || current.ride.id !== recorder.ride.id) return;
    drawList();
    drawSummary();
    drawSplits();
    const latest = stickToLatest && !playing;
    stickToLatest = false;
    if (latest) cursorT = current.points[current.points.length - 1].t;
    drawCharts();
    drawTrack(false);
    drawCursor();
    if (latest) keepRiderInView();
  }

  const recorder = RD.createRecorder({
    fix(fix) {
      const u = RD.units.get();
      $('liveText').textContent = fix.speed == null ? 'Recording' : `Recording · ${RD.fmt.speed(fix.speed, u)} ${u.speedLabel}`;
    },
    async ride(updated, point) {
      const at = rides.findIndex((r) => r.id === updated.id);
      if (at >= 0) rides[at] = updated;
      if (current && current.ride.id === updated.id) {
        current.ride = updated;
        const newest = current.points[current.points.length - 1].t;
        if (point && point.t > newest) {
          // Keep following only if you haven't scrubbed back to look at something.
          if (cursorT >= newest - 500) stickToLatest = true;
          if (stickToLatest) cursorT = point.t;
          current.points.push(point);
          addHeadings(current.points, current.points.length - 1);
          if (!liveTimer) liveTimer = setTimeout(redrawLive, 2000);
        }
      } else if (!current && updated.count >= 2) {
        await select(updated.id);
      }
    },
    gpsError(error) {
      if (error.code === 1) {
        $('live').hidden = true;
        toast('Location is blocked, so this page can’t add to the ride.', 9000);
        drawAll(false);
      }
    },
    returned() { toast('GPS paused while this page was off screen.'); },
    storageError() { toast('Couldn’t save a GPS point. Free up storage on this device.'); },
    async endedElsewhere() {
      $('live').hidden = true;
      await loadRides();
      if (current) await select(current.ride.id);
    }
  });

  // ---------- Controls ----------

  function wire() {
    $('openBtn').addEventListener('click', () => $('fileInput').click());
    $('emptyOpen').addEventListener('click', () => $('fileInput').click());
    $('fileInput').addEventListener('change', (e) => {
      const files = Array.from(e.target.files);
      e.target.value = '';
      if (files.length) importFiles(files);
    });
    $('sampleBtn').addEventListener('click', () => select('sample'));

    let dragDepth = 0;
    const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');
    window.addEventListener('dragenter', (e) => { if (hasFiles(e)) { dragDepth++; $('dropzone').hidden = false; } });
    window.addEventListener('dragleave', (e) => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; $('dropzone').hidden = true; } });
    window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
    window.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      $('dropzone').hidden = true;
      importFiles(Array.from(e.dataTransfer.files));
    });

    $('sendBtn').textContent = canShareFiles() ? 'Send to laptop' : 'Download GPX';
    $('sendBtn').addEventListener('click', () => {
      deliver(RD.gpx.build([current]), `ride-${RD.gpx.stamp(current.ride.startedAt)}.gpx`);
    });
    $('backupBtn').addEventListener('click', async () => {
      const entries = [];
      for (const ride of rides) entries.push({ ride, points: await RD.store.getPoints(ride.id) });
      deliver(RD.gpx.build(entries.filter((e) => e.points.length > 1)), `ride-dash-backup-${RD.gpx.stamp(Date.now())}.gpx`);
    });

    $('renameBtn').addEventListener('click', () => {
      const id = current.ride.id;
      const dialog = $('renameDialog');
      $('renameInput').value = RD.fmt.rideName(current.ride);
      dialog.returnValue = '';
      dialog.onclose = async () => {
        if (dialog.returnValue !== 'save') return;
        await RD.store.updateRide(id, { name: $('renameInput').value.trim() || null });
        await loadRides();
        if (current && current.ride.id === id) {
          current.ride = rides.find((r) => r.id === id);
          drawList();
          drawSummary();
        }
      };
      dialog.showModal();
    });
    // Pressing Enter in the box saves; without this it would press Cancel.
    $('renameInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); $('renameDialog').close('save'); }
    });

    $('deleteBtn').addEventListener('click', () => {
      const id = current.ride.id;
      const dialog = $('deleteDialog');
      $('deleteText').textContent = `“${RD.fmt.rideName(current.ride)}” will be removed from this device. This can’t be undone. Synced copies and other devices keep it.`;
      dialog.returnValue = '';
      dialog.onclose = async () => {
        if (dialog.returnValue !== 'delete') return;
        const gone = rides.find((r) => r.id === id);
        if (gone) RD.sync.forget(gone.startedAt);
        await RD.store.deleteRide(id);
        await loadRides();
        await select(rides.length ? rides[0].id : null);
        toast('Ride deleted.');
      };
      dialog.showModal();
    });

    $('finishBtn').addEventListener('click', async () => {
      const id = current.ride.id;
      await RD.store.finishRide(id);
      RD.sync.run();
      await loadRides();
      await select(rides.some((r) => r.id === id) ? id : rides.length ? rides[0].id : null);
    });

    $('topTile').addEventListener('click', () => {
      const fastest = fastestPoint();
      if (!fastest) return;
      pause();
      cursorT = fastest.t;
      drawCursor();
      window.scrollTo(0, 0);
      if (map) map.setView([fastest.lat, fastest.lon], Math.max(map.getZoom(), 15));
    });

    document.querySelectorAll('[data-map]').forEach((button) => button.addEventListener('click', () => {
      RD.prefs.set('basemap', button.dataset.map);
      setBasemap(button.dataset.map);
    }));
    $('fitBtn').addEventListener('click', fitRide);
    $('followBtn').addEventListener('click', () => {
      follow = !follow;
      $('followBtn').setAttribute('aria-pressed', String(follow));
      if (follow) keepRiderInView();
    });

    $('playBtn').addEventListener('click', () => (playing ? pause() : play()));
    $('scrub').addEventListener('input', () => {
      if (!current) return;
      const t0 = current.points[0].t;
      const t1 = current.points[current.points.length - 1].t;
      scrubTo(t0 + Number($('scrub').value) / 1000 * (t1 - t0));
    });

    document.addEventListener('keydown', (e) => {
      if (!current || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.target.closest('input, select, button, a, dialog, textarea')) return;
      if (e.target.closest('#map') && e.key !== ' ') return; // arrows pan the map
      if (e.key === ' ') {
        e.preventDefault();
        if (playing) pause(); else play();
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const jump = (e.shiftKey ? 10 : 1) * (e.key === 'ArrowRight' ? 1 : -1);
        const i = Math.min(current.points.length - 1, Math.max(0, indexAt(current.points, cursorT) + jump));
        scrubTo(current.points[i].t);
      }
    });

    function labelButtons() {
      $('themeBtn').textContent = 'Light: ' + RideTheme.label();
    }
    $('themeBtn').addEventListener('click', () => { RideTheme.next(); labelButtons(); });
    // A dialog jumps to its first button when it opens; start at the top instead.
    $('helpBtn').addEventListener('click', () => { $('help').showModal(); $('help').scrollTop = 0; });
    document.addEventListener('themechange', () => { labelButtons(); setBasemap(chosenBasemap()); });
    labelButtons();

    window.addEventListener('pageshow', async (e) => {
      if (!e.persisted) return;
      await loadRides();
      await select(current ? current.ride.id : rides[0] && rides[0].id);
    });
  }

  // Laptop: buttons sit in the header and over the map. Phone: below the map.
  function arrangeButtons() {
    const wide = window.matchMedia('(min-width: 900px) and (min-height: 560px)');
    const tools = document.querySelector('.map-tools');
    const actions = document.querySelector('.bar-actions');
    const bar = document.querySelector('.bar');
    const back = $('backLink');
    const live = $('live');
    const nav = node('div', { className: 'nav-row' });
    const place = () => {
      if (wide.matches) {
        bar.prepend(back);
        bar.querySelector('h1').after(live);
        bar.append(actions);
        document.querySelector('.mapwrap').append(tools);
        nav.remove();
      } else {
        // The title bar is hidden, so the way back leads the buttons.
        nav.append(back, tools);
        $('controls').append(nav, live, actions);
      }
    };    wide.addEventListener('change', place);
    place();
  }

  function wireSync() {
    const dialog = $('syncDialog');
    let formError = '';
    const draw = () => {
      const on = RD.sync.connected();
      const state = RD.sync.status();
      $('syncForm').hidden = on;
      $('syncOn').hidden = !on;
      $('syncWhere').textContent = RD.sync.repo();
      $('syncStatus').textContent = formError || state.message;
      $('syncStatus').classList.toggle('bad', Boolean(formError) || state.error);
      $('syncBtn').textContent = on && state.error ? 'Sync !' : 'Sync';
    };
    $('syncBtn').addEventListener('click', () => {
      formError = '';
      draw();
      dialog.showModal();
      dialog.scrollTop = 0;
    });
    dialog.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => dialog.close()));
    // Don't leave a typed key sitting in the box.
    dialog.addEventListener('close', () => { $('syncToken').value = ''; });
    $('syncForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('syncConnect').disabled = true;
      formError = '';
      $('syncStatus').textContent = 'Checking…';
      try {
        await RD.sync.connect($('syncRepo').value, $('syncToken').value);
        $('syncToken').value = '';
      } catch (err) {
        formError = err.message;
      }
      $('syncConnect').disabled = false;
      draw();
    });
    $('syncNow').addEventListener('click', () => RD.sync.run());
    $('syncOff').addEventListener('click', () => { RD.sync.disconnect(); draw(); drawList(); });
    document.addEventListener('ridesync', async (e) => {
      draw();
      if (e.detail.added) {
        await loadRides();
        if (!current && rides.length) await select(rides[0].id);
        else drawList();
        toast(`Synced ${e.detail.added} new ride${e.detail.added > 1 ? 's' : ''}.`);
      } else {
        drawList();
      }
    });
    // Suggest the storage that goes with this website's owner.
    const owner = location.hostname.endsWith('.github.io') ? location.hostname.split('.')[0] : '';
    $('syncRepo').value = owner ? owner + '/ride-data' : '';
    draw();
  }

  async function start() {
    wire();
    arrangeButtons();
    wireSync();
    wireFuel();
    setupMap();
    await loadRides();

    // A ride still recording carries on here, so switching pages loses nothing.
    const open = rides.find((r) => r.status === 'recording' && Date.now() - (r.lastT || r.createdAt) < RD.RESUME_WINDOW_MS);
    if (open && navigator.geolocation && window.isSecureContext) {
      recorder.resume(open);
      $('live').hidden = false;
    }

    const wanted = new URLSearchParams(location.search).get('ride');
    const known = wanted === 'sample' || rides.some((r) => r.id === wanted);
    const firstWithPath = rides.find((r) => r.count > 1);
    await select(known ? wanted : open ? open.id : firstWithPath ? firstWithPath.id : null);
  }

  start();
})();
