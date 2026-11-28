// GPX files are how a ride travels from the phone to the laptop. They also open
// in most other mapping apps.
window.RD = window.RD || {};

RD.gpx = (() => {
  const RD_NS = 'urn:ride-dash:gpx:1';
  const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
  // Control characters aren't allowed in XML at all.
  const escapeXml = (s) => String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/[&<>"']/g, (c) => ENTITIES[c]);

  function build(entries) {
    const out = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      `<gpx version="1.1" creator="Ride Dash" xmlns="http://www.topografix.com/GPX/1/1" xmlns:rd="${RD_NS}">`
    ];
    for (const { ride, points } of entries) {
      out.push('<trk>');
      if (ride.name) out.push(`<name>${escapeXml(ride.name)}</name>`);
      let seg = null;
      for (const p of points) {
        if (p.seg !== seg) {
          if (seg !== null) out.push('</trkseg>');
          out.push('<trkseg>');
          seg = p.seg;
        }
        const extra = [['speed', p.v], ['course', p.h], ['accuracy', p.acc], ['dist', p.dist], ['moving', p.mt]]
          .filter(([, value]) => value != null)
          .map(([tag, value]) => `<rd:${tag}>${value}</rd:${tag}>`).join('');
        out.push(`<trkpt lat="${p.lat.toFixed(7)}" lon="${p.lon.toFixed(7)}">` +
          (p.alt != null ? `<ele>${p.alt}</ele>` : '') +
          `<time>${new Date(p.t).toISOString()}</time><extensions>${extra}</extensions></trkpt>`);
      }
      if (seg !== null) out.push('</trkseg>');
      out.push('</trk>');
    }
    out.push('</gpx>');
    return out.join('\n');
  }

  function textOf(el, tag) {
    const node = el.getElementsByTagNameNS('*', tag)[0];
    return node ? node.textContent.trim() : '';
  }

  // A number from the file, or null if it's missing or not believable.
  function numberIn(el, tag, min, max) {
    const text = textOf(el, tag);
    const n = Number(text);
    return text !== '' && Number.isFinite(n) && n >= min && n <= max ? n : null;
  }

  function readTrack(trk) {
    const points = [];
    Array.from(trk.getElementsByTagNameNS('*', 'trkseg')).forEach((segment, segmentNumber) => {
      for (const el of segment.getElementsByTagNameNS('*', 'trkpt')) {
        const lat = parseFloat(el.getAttribute('lat'));
        const lon = parseFloat(el.getAttribute('lon'));
        const t = Date.parse(textOf(el, 'time'));
        if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180) || !Number.isFinite(t)) continue;
        points.push({
          t, lat, lon, seg: segmentNumber,
          alt: numberIn(el, 'ele', -500, 10000),
          v: numberIn(el, 'speed', 0, 150),
          h: numberIn(el, 'course', 0, 360),
          acc: numberIn(el, 'accuracy', 0, 100000),
          dist: numberIn(el, 'dist', 0, 1e8),
          mt: numberIn(el, 'moving', 0, 1e10)
        });
      }
    });
    points.sort((a, b) => a.t - b.t);
    return points.filter((p, i) => i === 0 || p.t !== points[i - 1].t);
  }

  // Files from other apps may only hold positions and times; work out the rest.
  function complete(points) {
    // Number the pieces of path 0, 1, 2... in time order.
    let seg = 0;
    let previousSource = points[0].seg;
    for (const p of points) {
      if (p.seg !== previousSource) { seg += 1; previousSource = p.seg; }
      p.seg = seg;
    }

    const hasTotals = points.every((p) => p.dist != null && p.mt != null);
    const derived = points.map((p, i) => {
      const other = i > 0 && points[i - 1].seg === p.seg ? points[i - 1] : points[i + 1];
      if (!other || other.seg !== p.seg) return 0;
      const speed = RD.geo.distance(p, other) / (Math.abs(p.t - other.t) / 1000);
      return Math.min(speed, RD.track.LIMITS.maxPlausible);
    });

    let dist = 0;
    let moving = 0;
    points.forEach((p, i) => {
      const prev = points[i - 1];
      if (p.v == null) {
        // Middle of three neighbours, which throws away single GPS spikes.
        const near = [derived[Math.max(0, i - 1)], derived[i], derived[Math.min(points.length - 1, i + 1)]].sort((a, b) => a - b);
        p.v = near[1] < RD.track.LIMITS.movingSpeed ? 0 : Math.round(near[1] * 100) / 100;
      }
      if (prev && prev.seg === p.seg && p.h == null && p.v > RD.track.LIMITS.headingSpeed) {
        p.h = Math.round(RD.geo.bearing(prev, p));
      }
      if (!hasTotals) {
        if (prev && prev.seg === p.seg && p.v >= RD.track.LIMITS.movingSpeed) {
          dist += RD.geo.distance(prev, p);
          moving += Math.min(p.t - prev.t, 20000);
        }
        p.dist = Math.round(dist * 10) / 10;
        p.mt = moving;
      }
    });
  }

  function toRide(name, points) {
    complete(points);
    const first = points[0];
    const last = points[points.length - 1];
    let maxSpeed = 0;
    for (const p of points) {
      if ((p.acc == null || p.acc <= RD.track.LIMITS.goodAccuracy) && p.v > maxSpeed) maxSpeed = p.v;
    }
    const ride = Object.assign(RD.track.newRide(first.t), {
      name: name || null, status: 'done', imported: true,
      startedAt: first.t, endedAt: last.t, lastT: last.t,
      distance: last.dist, movingMs: last.mt, maxSpeed, count: points.length, seg: last.seg
    });
    points.forEach((p) => { p.rideId = ride.id; });
    return { ride, points };
  }

  function parse(text) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length || doc.documentElement.localName !== 'gpx') {
      throw new Error('That isn’t a GPX file.');
    }
    const rides = [];
    for (const trk of doc.getElementsByTagNameNS('*', 'trk')) {
      const points = readTrack(trk);
      if (points.length < 2) continue;
      const nameEl = Array.from(trk.children).find((c) => c.localName === 'name');
      rides.push(toRide(nameEl ? nameEl.textContent.trim().slice(0, 80) : '', points));
    }
    if (!rides.length) throw new Error('No ride found. The GPX file needs a track with a time on each point.');
    return rides;
  }

  function stamp(t) {
    const d = new Date(t);
    const two = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}`;
  }

  return { build, parse, stamp };
})();
