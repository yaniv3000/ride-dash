// Current weather from Open-Meteo (free, no account). Only a position rounded to
// about 1 km is sent, with no cookies and no address of this page.
window.RD = window.RD || {};

RD.weather = (() => {
  const ENDPOINT = 'https://api.open-meteo.com/v1/forecast';
  const CACHE_KEY = 'weather';
  const REFRESH_MS = 10 * 60000;  // new reading this often
  const MIN_GAP_MS = 2 * 60000;   // never more often than this on its own
  const RETRY_MS = 60000;         // after a failure
  const MOVE_METRES = 8000;       // or once you've ridden this far
  const OLD_MS = 30 * 60000;      // flagged as old
  const EXPIRED_MS = 3 * 3600000; // too old to show

  const CODES = {
    0: ['Clear', 'clear'], 1: ['Mostly clear', 'clear'], 2: ['Partly cloudy', 'partly'], 3: ['Overcast', 'cloud'],
    45: ['Fog', 'fog'], 48: ['Freezing fog', 'fog'],
    51: ['Light drizzle', 'rain'], 53: ['Drizzle', 'rain'], 55: ['Heavy drizzle', 'rain'],
    56: ['Freezing drizzle', 'rain'], 57: ['Freezing drizzle', 'rain'],
    61: ['Light rain', 'rain'], 63: ['Rain', 'rain'], 65: ['Heavy rain', 'rain'],
    66: ['Freezing rain', 'rain'], 67: ['Freezing rain', 'rain'],
    71: ['Light snow', 'snow'], 73: ['Snow', 'snow'], 75: ['Heavy snow', 'snow'], 77: ['Snow grains', 'snow'],
    80: ['Light showers', 'rain'], 81: ['Showers', 'rain'], 82: ['Heavy showers', 'rain'],
    85: ['Snow showers', 'snow'], 86: ['Snow showers', 'snow'],
    95: ['Thunderstorm', 'storm'], 96: ['Storm with hail', 'storm'], 99: ['Storm with hail', 'storm']
  };

  const CLOUD = 'M13 36h23a8 8 0 0 0 1-15.9A12 12 0 0 0 14 22a7 7 0 0 0-1 14Z';
  const LOW_CLOUD = 'M13 29h23a8 8 0 0 0 1-15.9A12 12 0 0 0 14 15a7 7 0 0 0-1 14Z';
  const SUN = '<circle class="sun" cx="24" cy="24" r="9"/><path class="sun-ray" d="M24 5v6M24 37v6M5 24h6M37 24h6M10.6 10.6l4.2 4.2M33.2 33.2l4.2 4.2M10.6 37.4l4.2-4.2M33.2 14.8l4.2-4.2"/>';
  const MOON = '<path class="moon" d="M30 8a17 17 0 1 0 11 27A14 14 0 0 1 30 8Z"/>';
  const ICONS = {
    clear: (day) => (day ? SUN : MOON),
    partly: (day) => `<g transform="translate(15 -2) scale(0.66)">${day ? SUN : MOON}</g><path class="cloud" d="${CLOUD}"/>`,
    cloud: () => `<path class="cloud" d="${CLOUD}"/>`,
    fog: () => `<path class="cloud" d="${LOW_CLOUD}"/><path class="line" d="M9 35h30M13 42h22"/>`,
    rain: () => `<path class="cloud" d="${LOW_CLOUD}"/><path class="drop" d="M17 34l-3 8M26 34l-3 8M35 34l-3 8"/>`,
    snow: () => `<path class="cloud" d="${LOW_CLOUD}"/><path class="flake" d="M15 36h.1M24 41h.1M33 36h.1M19 44h.1M30 44h.1"/>`,
    storm: () => `<path class="cloud" d="${LOW_CLOUD}"/><path class="bolt" d="M26 29l-8 10h6l-3 8 10-12h-6l4-6Z"/>`
  };

  function describe(code, isDay) {
    const [text, kind] = CODES[code] || ['Weather', 'cloud'];
    return { text, kind, svg: ICONS[kind](isDay) };
  }

  function urlFor(lat, lon) {
    const query = new URLSearchParams({
      latitude: lat.toFixed(2), longitude: lon.toFixed(2),
      current: 'temperature_2m,apparent_temperature,weather_code,is_day,precipitation,wind_speed_10m,wind_direction_10m,wind_gusts_10m',
      hourly: 'precipitation_probability',
      forecast_days: '2', timezone: 'auto', timeformat: 'unixtime', wind_speed_unit: 'ms'
    });
    return ENDPOINT + '?' + query;
  }

  function parse(json, lat, lon, now) {
    const c = json && json.current;
    if (!c || !Number.isFinite(c.temperature_2m)) throw new Error('Unexpected weather reply');
    const hourly = json.hourly || {};
    return {
      fetchedAt: now, lat, lon,
      tempC: c.temperature_2m, feelsC: c.apparent_temperature,
      code: c.weather_code, isDay: c.is_day === 1, precipitationMm: c.precipitation,
      windMs: c.wind_speed_10m, windFrom: c.wind_direction_10m, gustMs: c.wind_gusts_10m,
      hours: (hourly.time || []).map((t, i) => [t * 1000, hourly.precipitation_probability[i]])
    };
  }

  // Highest chance of rain from the current hour through the next two.
  function rainChance(w, now) {
    const soon = w.hours.filter(([t, p]) => p != null && t > now - 3600000 && t <= now + 2 * 3600000);
    return soon.length ? Math.max(...soon.map(([, p]) => p)) : null;
  }

  // The one thing a rider most needs to know, or nothing.
  function warning(w, now) {
    const chance = rainChance(w, now);
    if (w.code >= 95) return 'Thunderstorm';
    if ([48, 56, 57, 66, 67].includes(w.code) || w.tempC <= 3) return 'Watch for ice';
    if ((w.code >= 71 && w.code <= 77) || w.code === 85 || w.code === 86) return 'Snow';
    if (w.precipitationMm > 0 || (w.code >= 51 && w.code <= 82)) return 'Wet roads';
    if (w.gustMs >= 13) return 'Strong gusts';
    if (chance >= 50) return 'Rain likely soon';
    if (w.code === 45) return 'Fog';
    return null;
  }

  function create(onChange) {
    let data = null;
    let busy = false;
    let failedAt = 0;
    let attemptedAt = 0;

    try {
      const cached = JSON.parse(RD.prefs.get(CACHE_KEY, 'null'));
      if (cached && Number.isFinite(cached.tempC) && Date.now() - cached.fetchedAt < EXPIRED_MS) data = cached;
    } catch (e) { /* ignore a damaged cache */ }

    const status = () => ({
      data: data && Date.now() - data.fetchedAt < EXPIRED_MS ? data : null,
      old: Boolean(data) && Date.now() - data.fetchedAt > OLD_MS,
      busy,
      failed: failedAt > 0
    });

    async function update(lat, lon, force) {
      if (busy) return;
      const now = Date.now();
      if (!force) {
        if (now - attemptedAt < (failedAt ? RETRY_MS : MIN_GAP_MS)) return;
        const fresh = data && now - data.fetchedAt < REFRESH_MS &&
          RD.geo.distance(data, { lat, lon }) < MOVE_METRES;
        if (fresh) return;
      }
      busy = true;
      attemptedAt = now;
      onChange(status());
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), 12000);
      try {
        const near = { lat: Number(lat.toFixed(2)), lon: Number(lon.toFixed(2)) };
        const response = await fetch(urlFor(near.lat, near.lon), {
          signal: abort.signal, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store'
        });
        if (!response.ok) throw new Error('Weather service said ' + response.status);
        data = parse(await response.json(), near.lat, near.lon, Date.now());
        failedAt = 0;
        RD.prefs.set(CACHE_KEY, JSON.stringify(data));
      } catch (err) {
        failedAt = Date.now();
      } finally {
        clearTimeout(timer);
        busy = false;
        onChange(status());
      }
    }

    return { update, status };
  }

  return { create, describe, rainChance, warning };
})();
