// Copies finished rides between your devices through a PRIVATE GitHub
// repository, one GPX file per ride. Nothing is sent until you connect it.
// The access key is kept only in this browser and sent only to api.github.com.
window.RD = window.RD || {};

RD.sync = (() => {
  const API = 'https://api.github.com';
  const FOLDER = 'rides';

  function readJson(key, fallback) {
    try { return JSON.parse(RD.prefs.get(key, 'null')) || fallback; }
    catch (e) { return fallback; }
  }
  const writeJson = (key, value) => RD.prefs.set(key, JSON.stringify(value));

  const config = () => readJson('sync', null);
  // Ride start times already in storage, and ones deleted here on purpose.
  const synced = () => readJson('sync-done', []);
  const skipped = () => readJson('sync-skip', []);
  const status = () => readJson('sync-status', { at: 0, message: '', error: false });

  let running = null;

  function report(message, error, extra) {
    writeJson('sync-status', { at: Date.now(), message, error: Boolean(error) });
    document.dispatchEvent(new CustomEvent('ridesync', { detail: Object.assign({ added: 0 }, extra) }));
  }

  async function request(cfg, path, options) {
    const opts = options || {};
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 60000);
    try {
      return await fetch(API + path, {
        method: opts.method || 'GET',
        body: opts.body,
        headers: {
          Authorization: 'Bearer ' + cfg.token,
          Accept: opts.accept || 'application/vnd.github+json'
        },
        signal: abort.signal, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer'
      });
    } catch (e) {
      throw new Error('No connection. Rides will sync next time.');
    } finally {
      clearTimeout(timer);
    }
  }

  function problem(response) {
    if (response.status === 401) return new Error('GitHub refused the access key. It may be mistyped or expired.');
    if (response.status === 403 || response.status === 429) {
      return new Error('GitHub said no. Check the key can read and write Contents, or try again later.');
    }
    if (response.status === 404) return new Error('Storage not found. Check its name, and that the key includes it.');
    return new Error(`GitHub error ${response.status}. Try again later.`);
  }

  // Ride history must never land somewhere public, so this is checked every time.
  async function requirePrivate(cfg) {
    const response = await request(cfg, `/repos/${cfg.repo}`);
    if (!response.ok) throw problem(response);
    if ((await response.json()).private !== true) {
      throw new Error('That repository is public, so nothing was sent. Use a private one.');
    }
  }

  function toBase64(text) {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
    return btoa(binary);
  }

  // Files are named by the ride's start time, which every device agrees on.
  const sameRide = (a, b) => Math.abs(a - b) < 1000;

  async function listRemote(cfg) {
    const response = await request(cfg, `/repos/${cfg.repo}/contents/${FOLDER}`);
    if (response.status === 404) return []; // nothing uploaded yet
    if (!response.ok) throw problem(response);
    return (await response.json())
      .map((f) => ({ name: f.name, startedAt: Number((/^(\d+)\.gpx$/.exec(f.name) || [])[1]) }))
      .filter((f) => f.startedAt);
  }

  async function exchange(cfg) {
    await requirePrivate(cfg);
    const remote = await listRemote(cfg);
    const local = await RD.store.listRides();
    const done = remote.map((f) => f.startedAt);
    let uploaded = 0;
    let added = 0;
    let unreadable = 0;

    for (const ride of local) {
      if (ride.status !== 'done' || ride.count < 2) continue;
      if (remote.some((f) => sameRide(f.startedAt, ride.startedAt))) continue;
      const points = await RD.store.getPoints(ride.id);
      if (points.length < 2) continue;
      const response = await request(cfg, `/repos/${cfg.repo}/contents/${FOLDER}/${points[0].t}.gpx`, {
        method: 'PUT',
        body: JSON.stringify({ message: 'Add a ride', content: toBase64(RD.gpx.build([{ ride, points }])) })
      });
      // 422 means another device uploaded this ride a moment ago.
      if (!response.ok && response.status !== 422) throw problem(response);
      done.push(points[0].t);
      uploaded++;
    }

    const removedHere = skipped();
    for (const file of remote) {
      if (local.some((r) => sameRide(r.startedAt, file.startedAt))) continue;
      if (removedHere.some((t) => sameRide(t, file.startedAt))) continue;
      const response = await request(cfg, `/repos/${cfg.repo}/contents/${FOLDER}/${file.name}`,
        { accept: 'application/vnd.github.raw+json' });
      if (!response.ok) throw problem(response);
      try {
        const entry = RD.gpx.parse(await response.text())[0];
        await RD.store.saveRide(entry.ride, entry.points);
        added++;
      } catch (e) {
        unreadable++;
      }
    }

    writeJson('sync-done', done);
    return { uploaded, added, unreadable };
  }

  // Safe to call at any time: does nothing until sync is set up.
  function run() {
    const cfg = config();
    if (!cfg) return Promise.resolve(null);
    if (running) return running;
    report('Syncing…', false);
    running = exchange(cfg).then((r) => {
      const parts = [`${r.uploaded} sent, ${r.added} received.`];
      if (r.unreadable) parts.push(`${r.unreadable} stored file couldn’t be read.`);
      report('Up to date. ' + parts.join(' '), r.unreadable > 0, r);
      return r;
    }).catch((err) => {
      report(err.message || 'Sync didn’t finish.', true);
      return null;
    }).finally(() => { running = null; });
    return running;
  }

  // Saves the setup only once the storage has been checked.
  async function connect(repo, token) {
    const cfg = { repo: repo.trim().replace(/^https:\/\/github\.com\//, '').replace(/\/$/, ''), token: token.trim() };
    if (!/^[\w.-]+\/[\w.-]+$/.test(cfg.repo)) throw new Error('Enter the storage as owner/name.');
    if (!cfg.token) throw new Error('Paste your access key.');
    await requirePrivate(cfg);
    const before = config();
    if (!before || before.repo !== cfg.repo) { writeJson('sync-done', []); writeJson('sync-skip', []); }
    writeJson('sync', cfg);
    RD.store.persist();
    return run();
  }

  function disconnect() {
    writeJson('sync', null);
    writeJson('sync-done', []);
    report('', false);
  }

  return {
    run, connect, disconnect, status,
    connected: () => config() !== null,
    repo: () => (config() ? config().repo : ''),
    isSynced: (startedAt) => synced().some((t) => sameRide(t, startedAt)),
    // A ride deleted on this device shouldn't download again.
    forget(startedAt) { writeJson('sync-skip', skipped().concat(startedAt)); }
  };
})();

// Catch up whenever the app opens, returns to the screen or gets signal back.
window.addEventListener('load', () => { RD.sync.run(); });
window.addEventListener('online', () => { RD.sync.run(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) RD.sync.run(); });
