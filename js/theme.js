// Day and night riding modes. Loaded in <head> so the right one is in place
// before the page paints. The mode changes by itself at sunset and sunrise,
// worked out on the phone so it needs no signal. Tapping Day or Night overrides
// it until the next sunset or sunrise.
(function () {
  var OVERRIDE_KEY = 'ride-dash.override';
  var PLACE_KEY = 'ride-dash.place';
  var HORIZON = -0.833; // the sun's top edge is on the horizon
  var darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
  var COLOURS = { day: '#ffffff', night: '#000000' };

  function store(key, value) {
    try {
      if (value === undefined) return localStorage.getItem(key);
      localStorage.setItem(key, value);
    } catch (e) { /* private window */ }
    return null;
  }

  // Height of the sun above the horizon in degrees (accurate to a fraction of a degree).
  function sunAltitude(time, lat, lon) {
    var rad = Math.PI / 180;
    var days = time / 86400000 + 2440587.5 - 2451545;
    var anomaly = (357.529 + 0.98560028 * days) * rad;
    var meanLongitude = 280.459 + 0.98564736 * days;
    var ecliptic = (meanLongitude + 1.915 * Math.sin(anomaly) + 0.02 * Math.sin(2 * anomaly)) * rad;
    var tilt = (23.439 - 0.00000036 * days) * rad;
    var ascension = Math.atan2(Math.cos(tilt) * Math.sin(ecliptic), Math.cos(ecliptic)) / rad;
    var declination = Math.asin(Math.sin(tilt) * Math.sin(ecliptic));
    var sidereal = ((18.697374558 + 24.06570982441908 * days) % 24) * 15;
    var hourAngle = (sidereal + lon - ascension) * rad;
    return Math.asin(Math.sin(lat * rad) * Math.sin(declination) +
      Math.cos(lat * rad) * Math.cos(declination) * Math.cos(hourAngle)) / rad;
  }

  // The next time the sun crosses the horizon, going down (sunset) or up
  // (sunrise). Null where that doesn't happen within two days.
  function nextCrossing(from, lat, lon, goingDown) {
    var STEP = 600000;
    var wasUp = sunAltitude(from, lat, lon) > HORIZON;
    for (var t = from + STEP; t <= from + 50 * 3600000; t += STEP) {
      var up = sunAltitude(t, lat, lon) > HORIZON;
      if (up !== wasUp && up !== goingDown) {
        var low = t - STEP;
        var high = t;
        while (high - low > 5000) {
          var middle = (low + high) / 2;
          if ((sunAltitude(middle, lat, lon) > HORIZON) === wasUp) low = middle;
          else high = middle;
        }
        return high;
      }
      wasUp = up;
    }
    return null;
  }
  // Rough last position (to about 10 km), kept on this device only.
  var place = null;
  var saved = (store(PLACE_KEY) || '').split(',').map(Number);
  if (saved.length === 2 && isFinite(saved[0]) && isFinite(saved[1])) place = { lat: saved[0], lon: saved[1] };

  var override = null; // { mode, until }
  try { override = JSON.parse(store(OVERRIDE_KEY) || 'null'); } catch (e) { override = null; }
  var mode = null;

  // What the sun says. Before any location is known, follow the phone's setting.
  function automatic(now) {
    if (place) return sunAltitude(now, place.lat, place.lon) > HORIZON ? 'day' : 'night';
    return darkQuery.matches ? 'night' : 'day';
  }

  function resolve() {
    var now = Date.now();
    if (override && now < override.until) return override.mode;
    override = null;
    return automatic(now);
  }
  function apply() {
    var next = resolve();
    if (next === mode) return;
    mode = next;
    document.documentElement.dataset.theme = mode;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', COLOURS[mode]);
    document.dispatchEvent(new CustomEvent('themechange', { detail: mode }));
  }

  function set(next) {
    if (next !== 'day' && next !== 'night') return;
    var now = Date.now();
    override = null;
    if (next !== automatic(now)) {
      var changes = place ? [nextCrossing(now, place.lat, place.lon, true), nextCrossing(now, place.lat, place.lon, false)]
        .filter(function (t) { return t; }) : [];
      override = { mode: next, until: changes.length ? Math.min.apply(null, changes) : now + 12 * 3600000 };
    }
    store(OVERRIDE_KEY, JSON.stringify(override));
    apply();
  }

  apply();
  if (darkQuery.addEventListener) darkQuery.addEventListener('change', apply);
  setInterval(apply, 15000);
  document.addEventListener('visibilitychange', apply);

  window.RideTheme = {
    mode: function () { return mode; },
    label: function () { return mode === 'night' ? 'Night' : 'Day'; },
    set: set,
    next: function () { set(mode === 'night' ? 'day' : 'night'); },
    updatePlace: function (lat, lon) {
      var rounded = { lat: Math.round(lat * 10) / 10, lon: Math.round(lon * 10) / 10 };
      if (place && place.lat === rounded.lat && place.lon === rounded.lon) return;
      place = rounded;
      store(PLACE_KEY, rounded.lat + ',' + rounded.lon);
      apply();
    },
    sunAltitude: sunAltitude,
    // Uses the position given, or else the last one this device knew.
    nextSunset: function (from, at) {
      var where = at || place;
      return where ? nextCrossing(from, where.lat, where.lon, true) : null;
    },
    hasPlace: function () { return place !== null; }
  };
})();
