// Small shared helpers: geography, units, formatting, preferences.
window.RD = window.RD || {};

RD.geo = (() => {
  const EARTH_RADIUS_M = 6371008.8;
  const rad = (d) => d * Math.PI / 180;
  const POINTS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

  function distance(a, b) {
    const dLat = rad(b.lat - a.lat);
    const dLon = rad(b.lon - a.lon);
    const h = Math.sin(dLat / 2) ** 2 +
      Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  function bearing(a, b) {
    const dLon = rad(b.lon - a.lon);
    const y = Math.sin(dLon) * Math.cos(rad(b.lat));
    const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) -
      Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(dLon);
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }

  const cardinal = (deg) => POINTS[Math.round(deg / 45) % 8];

  return { distance, bearing, cardinal };
})();

RD.prefs = {
  get(key, fallback) {
    try { const v = localStorage.getItem('ride-dash.' + key); return v === null ? fallback : v; }
    catch (e) { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem('ride-dash.' + key, value); } catch (e) { /* private window */ }
  }
};

RD.units = (() => {
  const SYSTEMS = {
    mph: { key: 'mph', speed: 2.2369362921, speedLabel: 'mph', dist: 1 / 1609.344, distLabel: 'mi', elev: 3.280839895, elevLabel: 'ft', temp: (c) => c * 9 / 5 + 32, tempLabel: '°F', barMax: 100, barStep: 20, barSegments: 25 },
    kmh: { key: 'kmh', speed: 3.6, speedLabel: 'km/h', dist: 1 / 1000, distLabel: 'km', elev: 1, elevLabel: 'm', temp: (c) => c, tempLabel: '°C', barMax: 160, barStep: 40, barSegments: 32 }
  };
  let key = RD.prefs.get('units', 'mph') === 'kmh' ? 'kmh' : 'mph';
  return {
    get: () => SYSTEMS[key],
    toggle() { key = key === 'mph' ? 'kmh' : 'mph'; RD.prefs.set('units', key); return SYSTEMS[key]; }
  };
})();

RD.fmt = {
  duration(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor(s / 60) % 60;
    const two = (n) => String(n).padStart(2, '0');
    return h ? h + ':' + two(m) + ':' + two(s % 60) : m + ':' + two(s % 60);
  },
  distance(metres, u) {
    const v = metres * u.dist;
    return v < 100 ? v.toFixed(1) : String(Math.round(v));
  },
  speed(mps, u) { return mps == null ? '--' : String(Math.round(mps * u.speed)); },
  dateTime(t) {
    return new Date(t).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  },
  clock(t, seconds) {
    return new Date(t).toLocaleTimeString(undefined, seconds
      ? { hour: 'numeric', minute: '2-digit', second: '2-digit' }
      : { hour: 'numeric', minute: '2-digit' });
  },
  rideName(ride) { return ride.name || RD.fmt.dateTime(ride.startedAt); }
};

// Offline support. Skipped on file:// where service workers aren't allowed.
if ('serviceWorker' in navigator && window.isSecureContext && location.protocol !== 'file:') {
  window.addEventListener('load', () => { navigator.serviceWorker.register('sw.js').catch(() => {}); });
}
