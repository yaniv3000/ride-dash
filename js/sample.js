// A made-up ride so the map page can be tried before the first real one. It runs
// through the same recording logic as live GPS. It's never saved.
window.RD = window.RD || {};

RD.sampleRide = function () {
  const base = { lat: 38.62, lon: -78.35 };
  const metresPerDegree = 111320;

  const path = [];
  for (let i = 0; i <= 3000; i++) {
    const a = i / 3000 * 2 * Math.PI;
    const r = 5200 * (1 + 0.2 * Math.sin(3 * a) + 0.08 * Math.sin(7 * a + 1) + 0.025 * Math.sin(17 * a));
    path.push({
      lat: base.lat + r * Math.cos(a) * 0.8 / metresPerDegree,
      lon: base.lon + r * Math.sin(a) * 1.25 / (metresPerDegree * Math.cos(base.lat * Math.PI / 180))
    });
  }
  const along = [0];
  for (let i = 1; i < path.length; i++) along.push(along[i - 1] + RD.geo.distance(path[i - 1], path[i]));
  const total = along[along.length - 1];

  let index = 1;
  const at = (s) => {
    while (index < along.length - 1 && along[index] < s) index++;
    const f = (s - along[index - 1]) / (along[index] - along[index - 1] || 1);
    const a = path[index - 1];
    const b = path[index];
    return { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f, heading: RD.geo.bearing(a, b) };
  };

  const stops = [{ s: total * 0.37, seconds: 95 }, { s: total * 0.72, seconds: 40 }];
  const start = new Date();
  start.setDate(start.getDate() - 1);
  start.setHours(10, 12, 0, 0);

  const ride = RD.track.newRide(start.getTime());
  ride.id = 'sample';
  ride.name = 'Sample ride (made-up path)';
  const points = [];
  let t = start.getTime();
  let s = 0;
  let speed = 0;

  const feed = (where, v) => {
    const frac = s / total;
    const point = RD.track.addFix(ride, {
      t, lat: where.lat, lon: where.lon, acc: 5,
      alt: 320 + 150 * Math.sin(frac * 2 * Math.PI - 0.6) + 45 * Math.sin(frac * 11),
      speed: v, heading: v > 1.5 ? where.heading : null
    });
    if (point) points.push(point);
  };

  for (let guard = 0; s < total - 3 && guard < 20000; guard++) {
    const here = at(s);
    let target = 19 + 5.5 * Math.sin(s / 2100) + 2.5 * Math.sin(s / 517) + 1.2 * Math.sin(s / 140);
    const nextStop = stops.find((stop) => !stop.done);
    if (nextStop) target = Math.min(target, Math.max(1.2, Math.sqrt(2 * 1.6 * Math.max(0, nextStop.s - s))));
    target = Math.min(target, Math.max(1.2, Math.sqrt(2 * 1.6 * (total - s))));
    speed += Math.max(-2.2, Math.min(1.7, target - speed));
    s += speed;
    t += 1000;
    // One stretch is left out to show how a gap in GPS looks.
    if (!(s > total * 0.55 && s < total * 0.572)) feed(here, speed);
    if (nextStop && s >= nextStop.s - 2) {
      nextStop.done = true;
      for (let w = 0; w < nextStop.seconds; w++) { t += 1000; feed(here, 0); }
      speed = 0;
    }
  }
  ride.status = 'done';
  ride.endedAt = ride.lastT;
  return { ride, points };
};
