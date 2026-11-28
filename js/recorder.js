// Owns the GPS watch while a page is open: live readings, saving the active
// ride, and keeping the screen awake. Either page can run it, so switching from
// the speedometer to the map doesn't stop a recording.
window.RD = window.RD || {};

RD.RESUME_WINDOW_MS = 30 * 60 * 1000;

RD.createRecorder = function (handlers) {
  let watchId = null;
  let ride = null;
  let motion = null;
  let wake = null;
  let wakeStatus = 'off'; // off | on | unavailable
  let watchdog = null;
  let lastFixAt = 0;
  let watchStartedAt = 0;
  let hiddenAt = 0;
  let queue = Promise.resolve();

  const emit = (name, ...args) => { if (handlers[name]) handlers[name](...args); };

  function setWake(status) { wakeStatus = status; emit('wake', status); }

  async function keepAwake() {
    if (!('wakeLock' in navigator)) { setWake('unavailable'); return; }
    if (wake || document.visibilityState !== 'visible') return;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (watchId == null) { lock.release(); return; }
      wake = lock;
      lock.addEventListener('release', () => { if (wake === lock) { wake = null; setWake('off'); } });
      setWake('on');
    } catch (err) {
      setWake('unavailable');
    }
  }

  function clearWatch() {
    if (watchId != null) navigator.geolocation.clearWatch(watchId);
    watchId = null;
  }

  function startWatch() {
    clearWatch();
    watchStartedAt = Date.now();
    watchId = navigator.geolocation.watchPosition(onPosition, onGeoError, {
      enableHighAccuracy: true, maximumAge: 0, timeout: 20000
    });
  }

  function onPosition(position) {
    const fix = RD.track.readPosition(position, Date.now());
    const m = motion(fix);
    Object.assign(fix, { speed: m.speed, heading: m.heading, held: m.held });
    lastFixAt = Date.now();
    emit('fix', fix);

    if (!ride) return;
    const id = ride.id;
    const saved = Object.assign({}, fix, { heading: m.held ? null : m.heading });
    queue = queue.then(async () => {
      const result = await RD.store.appendFix(id, (r) => RD.track.addFix(r, saved));
      if (!ride || ride.id !== id) return;
      if (result.ended) {
        stop();
        emit('endedElsewhere', result.ride);
        return;
      }
      ride = result.ride;
      emit('ride', ride, result.point);
    }).catch((err) => emit('storageError', err));
  }

  async function onGeoError(error) {
    if (error.code !== 1) { emit('gpsError', error); return; }
    // Permission refused: stop, and don't leave an empty ride behind.
    const failed = ride;
    stop();
    if (failed) {
      await queue;
      if (failed.count < 2) await RD.store.finishRide(failed.id).catch(() => {});
    }
    emit('gpsError', error);
  }

  function begin() {
    motion = RD.track.createMotion();
    lastFixAt = 0;
    startWatch();
    keepAwake();
    clearInterval(watchdog);
    // iOS sometimes goes quiet without an error; a fresh watch wakes it up.
    watchdog = setInterval(() => {
      if (watchId == null || document.visibilityState !== 'visible') return;
      if (!wake) keepAwake(); // the phone can drop the lock at any time
      if (Date.now() - Math.max(lastFixAt, watchStartedAt) > 25000) startWatch();
    }, 3000);
  }

  function stop() {
    clearWatch();
    clearInterval(watchdog);
    watchdog = null;
    ride = null;
    if (wake) { const lock = wake; wake = null; lock.release().catch(() => {}); }
    setWake('off');
  }

  document.addEventListener('visibilitychange', () => {
    if (watchId == null) return;
    if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
    const away = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = 0;
    motion = RD.track.createMotion();
    startWatch();
    keepAwake();
    if (away > 8000) emit('returned', away);
  });

  window.addEventListener('pageshow', (e) => {
    if (e.persisted && watchId != null) { startWatch(); keepAwake(); }
  });

  return {
    get ride() { return ride; },
    get running() { return watchId != null; },
    get lastFixAt() { return lastFixAt; },
    get wakeStatus() { return wakeStatus; },

    async startRide() {
      const fresh = RD.track.newRide(Date.now());
      await RD.store.putRide(fresh);
      RD.store.persist();
      ride = fresh;
      begin();
      return fresh;
    },

    resume(existing) { ride = existing; begin(); },

    // Speed and compass only, for browsers that refuse to save anything.
    liveOnly() { ride = null; begin(); },

    async endRide() {
      const id = ride && ride.id;
      stop();
      await queue;
      return id ? RD.store.finishRide(id) : null;
    }
  };
};
