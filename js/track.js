// Turns raw GPS fixes into a speed, a direction and a clean recorded path.
// Pure logic: no screen or storage access.
window.RD = window.RD || {};

RD.track = (() => {
  const LIMITS = {
    maxAccuracy: 50,     // metres; worse fixes aren't recorded
    goodAccuracy: 25,    // metres; only fixes this good can set the top speed
    movingSpeed: 0.9,    // m/s (about 2 mph); below this counts as stopped
    headingSpeed: 1.5,   // m/s; GPS has no direction when you're barely moving
    stopHeartbeat: 15,   // seconds between saved points while stopped
    gapSeconds: 20,      // silence this long...
    gapMetres: 60,       // ...plus this much travel means part of the path is missing
    maxPlausible: 90     // m/s (about 200 mph); faster jumps are GPS glitches
  };

  const round = (n, places) => (n == null ? null : Math.round(n * 10 ** places) / 10 ** places);

  // Browser position -> plain fix object.
  function readPosition(pos, now) {
    const c = pos.coords;
    let t = pos.timestamp;
    if (!Number.isFinite(t) || Math.abs(now - t) > 86400000) t = now;
    return {
      t: Math.round(t),
      lat: c.latitude,
      lon: c.longitude,
      acc: c.accuracy,
      alt: Number.isFinite(c.altitude) ? c.altitude : null,
      gpsSpeed: Number.isFinite(c.speed) && c.speed >= 0 ? c.speed : null,
      gpsHeading: Number.isFinite(c.heading) && c.heading >= 0 ? c.heading : null
    };
  }

  // Live speed and direction. Uses the phone's own readings, and works them out
  // from recent positions when the phone doesn't supply them.
  function createMotion() {
    let recent = [];
    let heading = null;
    let anchor = null;

    return function (fix) {
      recent = recent.filter((r) => fix.t - r.t <= 6000);
      let speed = fix.gpsSpeed;
      if (speed == null && fix.acc <= LIMITS.maxAccuracy) {
        const ref = recent.find((r) => fix.t - r.t >= 1500);
        if (ref) {
          const d = RD.geo.distance(ref, fix);
          speed = d < Math.max(4, fix.acc * 0.5) ? 0 : d / ((fix.t - ref.t) / 1000);
          if (speed > LIMITS.maxPlausible) speed = null;
        }
      }
      if (speed != null && speed < LIMITS.movingSpeed) speed = 0;
      recent.push(fix);

      const held = speed == null || speed < LIMITS.headingSpeed;
      if (held) {
        anchor = fix;
      } else if (fix.gpsHeading != null) {
        heading = fix.gpsHeading;
        anchor = fix;
      } else if (!anchor) {
        anchor = fix;
      } else if (RD.geo.distance(anchor, fix) >= Math.max(10, Math.min(fix.acc, 25))) {
        heading = RD.geo.bearing(anchor, fix);
        anchor = fix;
      }
      return { speed, heading, held };
    };
  }

  function newRide(now) {
    return {
      id: 'r' + now.toString(36) + Math.random().toString(36).slice(2, 6),
      name: null, status: 'recording', createdAt: now, startedAt: now, endedAt: null,
      distance: 0, movingMs: 0, maxSpeed: 0, count: 0,
      seg: 0, rejects: 0, moving: false, last: null, lastT: null
    };
  }

  function commit(ride, fix, lat, lon, speed) {
    const point = {
      rideId: ride.id, t: fix.t, lat, lon,
      v: round(speed, 2), h: round(fix.heading, 0), alt: round(fix.alt, 1),
      acc: round(fix.acc, 0), seg: ride.seg,
      dist: round(ride.distance, 1), mt: Math.round(ride.movingMs)
    };
    if (point.v != null && fix.acc <= LIMITS.goodAccuracy && point.v > ride.maxSpeed) ride.maxSpeed = point.v;
    ride.last = { t: fix.t, lat, lon };
    ride.lastT = fix.t;
    ride.count += 1;
    return point;
  }

  // Adds a fix to a ride. Updates the ride's totals and returns the point to
  // save, or null if this fix shouldn't be saved.
  function addFix(ride, fix) {
    if (!(fix.acc <= LIMITS.maxAccuracy)) return null;
    const last = ride.last;
    if (!last) {
      ride.startedAt = fix.t;
      return commit(ride, fix, fix.lat, fix.lon, fix.speed);
    }

    const dt = (fix.t - last.t) / 1000;
    if (dt < 0.8) return null;
    const d = RD.geo.distance(last, fix);

    const glitch = d / dt > LIMITS.maxPlausible && d > fix.acc + 50;
    if (glitch) {
      ride.rejects += 1;
      if (ride.rejects < 5) return null;
    }
    ride.rejects = 0;

    const v = fix.speed;
    const moving = (v != null && v >= LIMITS.movingSpeed) || d > Math.max(20, fix.acc * 1.5);

    if (glitch || (dt > LIMITS.gapSeconds && d > LIMITS.gapMetres)) {
      // The path in between is unknown, so start a new piece and add no distance.
      ride.seg += 1;
      ride.moving = moving;
      return commit(ride, fix, fix.lat, fix.lon, v);
    }

    if (moving) {
      ride.distance += d;
      // After a quiet spell, count only the time the distance would have taken.
      const movingSeconds = dt <= 5 ? dt : Math.min(dt, Math.max(1, d / Math.max(v || 0, 1)));
      ride.movingMs += movingSeconds * 1000;
      ride.moving = true;
      return commit(ride, fix, fix.lat, fix.lon, v);
    }

    const justStopped = ride.moving;
    if (!justStopped && dt < LIMITS.stopHeartbeat) return null;
    ride.moving = false;
    // Hold a parked bike where it stopped so GPS wobble doesn't scribble on the map.
    return commit(ride, fix, justStopped ? fix.lat : last.lat, justStopped ? fix.lon : last.lon, 0);
  }

  return { LIMITS, readPosition, createMotion, newRide, addFix };
})();
