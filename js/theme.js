// Day and night riding modes. Loaded in <head> so the right one is in place
// before the page paints. "Auto" follows the real sun where you are, worked out
// on the phone, so it works with no signal.
(function () {
  var CHOICE_KEY = 'ride-dash.theme';
  var PLACE_KEY = 'ride-dash.place';
  var CHOICES = ['day', 'auto', 'night'];
  var DUSK_DEGREES = -2; // sun this far below the horizon: switch to night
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

  // The next time the sun's top edge drops below the horizon, or null where it
  // doesn't set within two days (far north or south).
  function nextSunset(from, lat, lon) {
    var HORIZON = -0.833;
    var STEP = 600000;
    var wasUp = sunAltitude(from, lat, lon) > HORIZON;
    for (var t = from + STEP; t <= from + 50 * 3600000; t += STEP) {
      var up = sunAltitude(t, lat, lon) > HORIZON;
      if (wasUp && !up) {
        var low = t - STEP;
        var high = t;
        while (high - low > 5000) {
          var middle = (low + high) / 2;
          if (sunAltitude(middle, lat, lon) > HORIZON) low = middle;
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

  var choice = store(CHOICE_KEY);
  if (CHOICES.indexOf(choice) < 0) choice = 'auto';
  var mode = null;

  function resolve() {
    if (choice !== 'auto') return choice;
    if (place) return sunAltitude(Date.now(), place.lat, place.lon) < DUSK_DEGREES ? 'night' : 'day';
    return darkQuery.matches ? 'night' : 'day';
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
    if (CHOICES.indexOf(next) < 0) return;
    choice = next;
    store(CHOICE_KEY, next);
    apply();
  }

  apply();
  if (darkQuery.addEventListener) darkQuery.addEventListener('change', apply);
  setInterval(apply, 60000);
  document.addEventListener('visibilitychange', apply);

  window.RideTheme = {
    choice: function () { return choice; },
    mode: function () { return mode; },
    label: function () { return { auto: 'Auto', day: 'Day', night: 'Night' }[choice]; },
    set: set,
    next: function () { set(CHOICES[(CHOICES.indexOf(choice) + 1) % CHOICES.length]); },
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
      return where ? nextSunset(from, where.lat, where.lon) : null;
    },
    hasPlace: function () { return place !== null; }
  };
})();
