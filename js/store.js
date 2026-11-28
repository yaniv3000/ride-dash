// Ride storage in IndexedDB. Both pages read and write here, which is how the
// speedometer and the map share the same GPS data on one device.
window.RD = window.RD || {};

RD.store = (() => {
  const DB_NAME = 'ride-dash';
  let dbPromise = null;

  function open() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore('rides', { keyPath: 'id' });
          req.result.createObjectStore('points', { keyPath: ['rideId', 't'] });
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => { db.close(); dbPromise = null; };
          db.onclose = () => { dbPromise = null; };
          resolve(db);
        };
        req.onerror = () => { dbPromise = null; reject(req.error); };
      });
    }
    return dbPromise;
  }

  // Runs `work` inside one transaction. Retries once because iOS Safari can drop
  // the database connection while a page is in the background.
  async function run(stores, mode, work) {
    for (let attempt = 0; ; attempt++) {
      try {
        const db = await open();
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(stores, mode);
          let result;
          tx.oncomplete = () => resolve(result);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('Saving was interrupted'));
          work(tx, (value) => { result = value; });
        });
      } catch (err) {
        if (attempt >= 1) throw err;
        dbPromise = null;
      }
    }
  }

  const pointRange = (id) => IDBKeyRange.bound([id, -Infinity], [id, Infinity]);

  return {
    listRides: () => run(['rides'], 'readonly', (tx, done) => {
      tx.objectStore('rides').getAll().onsuccess = (e) =>
        done(e.target.result.sort((a, b) => b.startedAt - a.startedAt));
    }),

    getPoints: (id) => run(['points'], 'readonly', (tx, done) => {
      tx.objectStore('points').getAll(pointRange(id)).onsuccess = (e) => done(e.target.result);
    }),

    putRide: (ride) => run(['rides'], 'readwrite', (tx) => { tx.objectStore('rides').put(ride); }),

    updateRide: (id, changes) => run(['rides'], 'readwrite', (tx, done) => {
      const rides = tx.objectStore('rides');
      rides.get(id).onsuccess = (e) => {
        if (!e.target.result) return;
        const ride = Object.assign(e.target.result, changes);
        rides.put(ride);
        done(ride);
      };
    }),

    // Reading the ride and writing the new point in one transaction means two
    // open pages can't double-count the same stretch of road.
    appendFix: (id, addFix) => run(['rides', 'points'], 'readwrite', (tx, done) => {
      const rides = tx.objectStore('rides');
      rides.get(id).onsuccess = (e) => {
        const ride = e.target.result;
        if (!ride || ride.status !== 'recording') { done({ ended: true, ride: ride || null }); return; }
        const point = addFix(ride);
        if (point) tx.objectStore('points').put(point);
        rides.put(ride);
        done({ ride, point });
      };
    }),

    // Closes a ride. One with fewer than two points has no path, so it's dropped.
    finishRide: (id) => run(['rides', 'points'], 'readwrite', (tx, done) => {
      const rides = tx.objectStore('rides');
      rides.get(id).onsuccess = (e) => {
        const ride = e.target.result;
        if (!ride) { done(null); return; }
        if (ride.count < 2) {
          rides.delete(id);
          tx.objectStore('points').delete(pointRange(id));
          done(null);
          return;
        }
        ride.status = 'done';
        ride.endedAt = ride.lastT;
        rides.put(ride);
        done(ride);
      };
    }),

    deleteRide: (id) => run(['rides', 'points'], 'readwrite', (tx) => {
      tx.objectStore('rides').delete(id);
      tx.objectStore('points').delete(pointRange(id));
    }),

    saveRide: (ride, points) => run(['rides', 'points'], 'readwrite', (tx) => {
      const store = tx.objectStore('points');
      store.delete(pointRange(ride.id));
      points.forEach((p) => store.put(p));
      tx.objectStore('rides').put(ride);
    }),

    // Asks the browser not to clear saved rides when it tidies up storage.
    persist() {
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    }
  };
})();
