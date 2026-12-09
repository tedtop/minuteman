// Fuel sheet values, shared with fbo-manager through /api/fuel_sheet (table airline_fuel_sheet): one sheet
// per flight and tail. This keeps a copy in localStorage so the sheet works with no signal or no database:
//
//   wingLoad.shared.v2  { "<flight>|<tail>": { values, pending, t } }
//     values   what the database last said
//     pending  typed here and not saved yet: { field: { v, id } }. Always wins over values, and is resent
//              until the server takes it.
//
// Sheets from before the table existed (wingLoad.sheet.v1 and wingLoad.adjustedWing.v1, keyed by flight
// only) are uploaded once per browser, into fields still empty in the database. Nothing here writes to or
// prunes those two keys; wingLoad.uploaded.v1 remembers which flights are done.
//
// Loads as a browser global (window.FuelSheetStore) and as a CommonJS module for the node tests.
(function (root) {
    const READING = { min: 0, max: 400000, integer: true };
    // Same ranges as api/fuel_sheet.js.
    const FIELDS = {
        wing_lbs: READING,
        before_left: READING, before_center: READING, before_right: READING,
        after_left: READING, after_center: READING, after_right: READING,
        density: { min: 5, max: 8 },
        truck_gallons: { min: 0, max: 60000 }
    };
    const ALL_FIELDS = [...Object.keys(FIELDS), 'fueled_at'];

    const STORE_KEY = 'wingLoad.shared.v2';
    const UPLOADED_KEY = 'wingLoad.uploaded.v1';
    const OLD_SHEET_KEY = 'wingLoad.sheet.v1';
    const OLD_WING_KEY = 'wingLoad.adjustedWing.v1';
    const OLD_DEFAULT_DENSITY = 6.79; // the old sheet stored it whether or not anyone typed it
    const OLD_INPUTS = {
        wlDensity: 'density', wlTruck: 'truck_gallons',
        'wl-before-left': 'before_left', 'wl-before-center': 'before_center', 'wl-before-right': 'before_right',
        'wl-after-left': 'after_left', 'wl-after-center': 'after_center', 'wl-after-right': 'after_right'
    };
    const DAY_MS = 24 * 3600 * 1000;
    const KEEP_SAVED_MS = 3 * DAY_MS;
    const KEEP_PENDING_MS = 14 * DAY_MS;
    const TIMEOUT_MS = 15000;
    // After a failed save the poll waits this long (doubling, with jitter) before trying again: 30 s, 1 min,
    // 2 min, then 5 min at most. A success starts over.
    const BACKOFF_FIRST_MS = 30000;
    const BACKOFF_MAX_MS = 300000;
    // A 404 (the other app has not recorded the flight yet) is asked again after this, or sooner if values or tail change.
    const NOT_FOUND_RETRY_MS = 300000;

    const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    const cleanTail = (tail) => String(tail || '').trim().toUpperCase();
    const keyOf = (flight, tail) => `${flight}|${cleanTail(tail)}`;
    const splitKey = (key) => {
        const i = key.lastIndexOf('|');
        return { flight: key.slice(0, i), tail: key.slice(i + 1) };
    };

    // A typed number ("8,250" is 8250), or undefined for blank or not a number.
    function parseNumber(text) {
        const s = String(text ?? '').replace(/[,\s]/g, '');
        return /^(\d+\.?\d*|\.\d+)$/.test(s) ? Number(s) : undefined;
    }

    // What a typed value means for a field: { value } (null = blank) or { invalid: true }.
    function parseField(field, text) {
        if (String(text ?? '').trim() === '') return { value: null };
        const rule = FIELDS[field];
        let n = parseNumber(text);
        if (n !== undefined && rule.integer) n = Math.round(n);
        return n === undefined || n < rule.min || n > rule.max ? { invalid: true } : { value: n };
    }

    // deps: { storage, fetch, onChange, lock, now, random }. storage may be null (blocked): values then last as
    // long as the page. lock(fn) runs fn while no other tab of this browser is saving. now and random are for tests.
    function createStore(deps) {
        const memory = {};
        let storage = deps.storage || null;
        const onChange = deps.onChange || (() => {});
        const lock = deps.lock || ((fn) => fn());
        const now = deps.now || Date.now;
        const random = deps.random || Math.random;

        function read(key) {
            if (!storage) return memory[key] || {};
            try {
                const v = JSON.parse(storage.getItem(key) || '{}');
                return v && typeof v === 'object' ? v : {};
            } catch (e) {
                return memory[key] || {};
            }
        }

        function write(key, value) {
            memory[key] = value;
            if (!storage) return;
            try {
                storage.setItem(key, JSON.stringify(value));
            } catch (e) {
                // Full or blocked: carry on in memory, starting from what could still be read.
                for (const k of [STORE_KEY, UPLOADED_KEY, OLD_SHEET_KEY, OLD_WING_KEY]) if (k !== key) memory[k] = read(k);
                storage = null;
            }
        }

        const isPendingEntry = (e) => Object.keys(e.pending).length > 0;

        // Read, change and write one entry in a single step, so two tabs don't work from old copies.
        function change(key, fn) {
            const all = read(STORE_KEY);
            const now = Date.now();
            for (const k of Object.keys(all)) {
                const e = all[k];
                if (!e || !e.values || !e.pending || now - e.t > (isPendingEntry(e) ? KEEP_PENDING_MS : KEEP_SAVED_MS)) delete all[k];
            }
            const entry = all[key] || { values: {}, pending: {} };
            fn(entry, all);
            entry.t = now;
            all[key] = entry;
            write(STORE_KEY, all);
        }

        // ---- Sheets from before the table existed ----

        function oldValues(flight) {
            const sheet = read(OLD_SHEET_KEY)[flight];
            const wing = read(OLD_WING_KEY)[flight];
            const typed = (sheet && sheet.sheet && sheet.sheet.values) || {};
            const out = {};
            for (const [input, field] of Object.entries(OLD_INPUTS)) {
                const { value, invalid } = parseField(field, typed[input]);
                if (invalid || value === null || (field === 'density' && value === OLD_DEFAULT_DENSITY)) continue;
                out[field] = value;
            }
            if (wing && Number.isFinite(Number(wing.wing))) {
                const { value } = parseField('wing_lbs', Math.floor(Number(wing.wing)));
                if (value != null) out.wing_lbs = value;
            }
            return out;
        }

        // A tab still running the old page can add to a flight after its upload: that is uploaded too.
        const isUploaded = (flight) => {
            const typedAt = Math.max(...[OLD_SHEET_KEY, OLD_WING_KEY].map((k) => Number((read(k)[flight] || {}).t) || 0));
            const done = read(UPLOADED_KEY);
            return has(done, flight) && done[flight] >= typedAt;
        };
        // Old values the database still has to get. Saves for the flight wait for them: a field cleared here
        // since must stay cleared.
        const hasOld = (flight) => !isUploaded(flight) && Object.keys(oldValues(flight)).length > 0;
        // Flights the server did not know (404), with what was sent and the tail QT showed then: not asked
        // again until one of them changes (or after a reload).
        const unknown = new Map();
        let screenTails = {}; // flight -> the tail on screen, from the latest sync()

        // False when the server can't be reached; the rest is uploaded on a later try.
        async function uploadOld() {
            const flights = new Set([...Object.keys(read(OLD_SHEET_KEY)), ...Object.keys(read(OLD_WING_KEY))]);
            for (const flight of flights) {
                if (!flight || isUploaded(flight)) continue;
                const startedAt = Date.now();
                const values = oldValues(flight);
                const sig = JSON.stringify([values, screenTails[flight] || '']);
                const seen = unknown.get(flight);
                if (seen && seen.sig === sig && now() - seen.at < NOT_FOUND_RETRY_MS) continue;
                if (Object.keys(values).length) {
                    const r = await request({ flightKey: flight, values, fillOnly: true });
                    if (r.status === 404) { unknown.set(flight, { sig, at: now() }); continue; }
                    // 400: never going to be accepted. Anything else: try again later.
                    if (!r.ok && r.status !== 400) return false;
                    if (r.ok) merge(r.body.sheet, {});
                }
                write(UPLOADED_KEY, { ...read(UPLOADED_KEY), [flight]: startedAt });
            }
            return true;
        }

        // ---- What the page reads and changes ----

        // Everything known about a sheet: typed here, else the database's, else (until it is uploaded) what
        // this browser kept before the table existed.
        function view(flight, tail) {
            const entry = read(STORE_KEY)[keyOf(flight, tail)] || { values: {}, pending: {} };
            const old = isUploaded(flight) ? {} : oldValues(flight);
            return Object.fromEntries(ALL_FIELDS.map((f) =>
                [f, has(entry.pending, f) ? entry.pending[f].v : entry.values[f] ?? old[f] ?? null]));
        }

        const pendingOf = (flight, tail) => (read(STORE_KEY)[keyOf(flight, tail)] || { pending: {} }).pending;

        let counter = 0;
        function set(flight, tail, field, value) {
            if (!flight || view(flight, tail)[field] === value) return;
            change(keyOf(flight, tail), (e) => {
                e.pending[field] = { v: value, id: `${Date.now()}-${++counter}-${Math.random()}` };
            });
        }

        // Forget an unsaved value (what is typed now is not a valid one).
        function unset(flight, tail, field) {
            if (has(pendingOf(flight, tail), field)) change(keyOf(flight, tail), (e) => { delete e.pending[field]; });
        }

        // A sheet started before QT had a tail number moves to the tail once there is one.
        function adoptTail(flight, tail) {
            const blank = keyOf(flight, '');
            if (!cleanTail(tail) || !has(read(STORE_KEY), blank)) return;
            change(keyOf(flight, tail), (e, all) => {
                if (all[blank]) e.pending = { ...all[blank].pending, ...e.pending };
                delete all[blank];
            });
        }

        // ---- Server ----

        async function request(body, query) {
            const abort = new AbortController();
            const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
            try {
                // keepalive: a save started as the page is closed or the phone locked still goes out.
                const res = await deps.fetch('/api/fuel_sheet' + (query || ''), body
                    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true, signal: abort.signal }
                    : { cache: 'no-store', signal: abort.signal });
                const data = await res.json();
                return { ok: res.ok && data.success === true, status: res.status, body: data };
            } catch (e) {
                return { ok: false, status: 0, body: {} };
            } finally {
                clearTimeout(timer);
            }
        }

        // Counts database answers to saves: a read that started before one may be older than it.
        let savesSeen = 0;

        function merge(row, sent) {
            if (!row) return;
            if (sent) savesSeen++;
            change(keyOf(row.flight_key, row.tail_number), (e) => {
                e.values = Object.fromEntries(ALL_FIELDS.map((f) => [f, row[f] ?? null]));
                // Typed again while the save was on its way: that newer value is still unsaved.
                for (const f of Object.keys(sent || {})) if (e.pending[f] && e.pending[f].id === sent[f].id) delete e.pending[f];
            });
        }

        const failed = new Set(); // sheets whose last save did not go through
        const notFound = new Map(); // sheet -> the unsaved fields the server answered 404 to: not sent again until they change
        const inFlight = new Set(); // "<sheet>|<field>" being sent right now

        // Sends some of a sheet's pending fields.
        async function post(key, sent) {
            const { flight, tail } = splitKey(key);
            const marks = Object.keys(sent).map((f) => `${key}|${f}`);
            marks.forEach((m) => inFlight.add(m));
            const r = await request({
                flightKey: flight, tailNumber: tail,
                values: Object.fromEntries(Object.entries(sent).map(([f, p]) => [f, p.v]))
            });
            marks.forEach((m) => inFlight.delete(m));
            if (r.ok) merge(r.body.sheet, sent);
            return r;
        }

        // The page is being hidden or the phone locked, and may not run again for hours: send what is unsaved
        // at once, without waiting for a save already on its way. Fields in that one are left to the retry,
        // so an older value can't land after a newer one.
        let leaving = Promise.resolve();
        function leave() {
            const all = read(STORE_KEY);
            const posts = Object.keys(all).map((key) => {
                const { flight, tail } = splitKey(key);
                if (!tail || hasOld(flight)) return null;
                const sent = Object.fromEntries(Object.entries(all[key].pending || {}).filter(([f]) => !inFlight.has(`${key}|${f}`)));
                return Object.keys(sent).length ? post(key, sent) : null;
            });
            leaving = Promise.all([leaving, ...posts]);
        }

        // 'saved', 'refused' (this sheet only) or 'down'.
        async function saveEntry(key) {
            const { flight, tail } = splitKey(key);
            let sent = { ...pendingOf(flight, tail) };
            const sig = JSON.stringify(Object.entries(sent).map(([f, p]) => [f, p.id]));
            const seen = notFound.get(key);
            if (seen && seen.sig === sig && now() - seen.at < NOT_FOUND_RETRY_MS) return 'refused';
            for (;;) {
                const r = await post(key, sent);
                if (r.ok) { notFound.delete(key); return 'saved'; }
                if (r.status === 404) { notFound.set(key, { sig, at: now() }); return 'refused'; }
                if (r.status !== 400) return 'down';
                // One field refused (a phone clock running ahead): save the others, keep that one for later.
                const bad = r.body.field;
                if (!bad || !has(sent, bad) || Object.keys(sent).length === 1) return 'refused';
                sent = { ...sent };
                delete sent[bad];
            }
        }

        async function savePass() {
            await leaving;
            let up = await uploadOld();
            const all = read(STORE_KEY);
            for (const key of Object.keys(all).filter((k) => splitKey(k).tail)) {
                const { flight, tail } = splitKey(key);
                const unsaved = () => Object.keys(pendingOf(flight, tail)).length > 0;
                if (up && unsaved() && !hasOld(flight)) up = (await saveEntry(key)) !== 'down';
                if (unsaved()) failed.add(key); else failed.delete(key);
            }
            onChange();
            return up;
        }

        // Backoff after failed saves, used by sync() only: typing, going online and leaving the page still send at once.
        let failures = 0;
        let retryAt = 0;
        function saved(ok) {
            if (ok) { failures = 0; retryAt = 0; return; }
            failures++;
            const wait = Math.min(BACKOFF_FIRST_MS * 2 ** (failures - 1), BACKOFF_MAX_MS);
            retryAt = now() + wait * (0.8 + 0.4 * random());
        }

        let running = null;
        let again = false;
        // One save at a time (across tabs too, with lock), so an older value can't land after a newer one.
        function flush() {
            if (running) { again = true; return running; }
            running = (async () => {
                try {
                    let up;
                    do { again = false; up = await lock(savePass); } while (again && up);
                    saved(up !== false);
                } finally {
                    running = null;
                }
            })();
            return running;
        }

        // On every poll: send what is unsaved, then read the flights on screen.
        async function sync(flights, tails) {
            const keys = [...new Set(flights.filter(Boolean))];
            screenTails = tails || {};
            // Backing off after a failed save: no save and no read (the server is struggling).
            if (now() < retryAt) return;
            await flush();
            if (!keys.length || now() < retryAt) return;
            const before = savesSeen;
            const r = await request(null, '?keys=' + keys.map(encodeURIComponent).join(','));
            if (!r.ok || !r.body.dbConnected || savesSeen !== before) return;
            r.body.sheets.forEach((row) => merge(row));
            onChange();
        }

        return {
            view, set, unset, adoptTail, flush, leave, sync,
            isPending: (flight, tail) => Object.keys(pendingOf(flight, tail)).length > 0,
            hasFailed: (flight, tail) => failed.has(keyOf(flight, tail))
        };
    }

    // ---- KMSO local time ----

    const PARTS = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Denver', hourCycle: 'h23',
        year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric'
    });
    // The KMSO wall clock at an instant, as if it were UTC.
    function wallClock(ms) {
        const p = Object.fromEntries(PARTS.formatToParts(ms).map((x) => [x.type, Number(x.value)]));
        return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    }
    const localHHMM = (ms) => new Date(wallClock(ms)).toISOString().slice(11, 16);

    // "05:52", with the date when it is not today: "23:55 (12/7)".
    function formatDone(iso, now = Date.now()) {
        const ms = Date.parse(iso);
        const day = new Date(wallClock(ms));
        const sameDay = day.toISOString().slice(0, 10) === new Date(wallClock(now)).toISOString().slice(0, 10);
        return localHHMM(ms) + (sameDay ? '' : ` (${day.getUTCMonth() + 1}/${day.getUTCDate()})`);
    }

    // The instant a typed KMSO "HH:MM" means when correcting the time in baseIso: the day that puts it
    // closest, never in the future. Undefined when there is none within 18 hours (15:00 typed at 14:00).
    function resolveLocalTime(hhmm, baseIso, now = Date.now()) {
        const m = /^([01]?\d|2[0-3]):([0-5]\d)/.exec(hhmm || '');
        if (!m) return undefined;
        const base = Date.parse(baseIso);
        const midnight = Math.floor(wallClock(base) / DAY_MS) * DAY_MS;
        const options = [-1, 0, 1].map((d) => {
            const wall = midnight + d * DAY_MS + (Number(m[1]) * 60 + Number(m[2])) * 60000;
            // Wall clock to instant; the second pass settles days when the clocks change.
            let at = wall + 7 * 3600 * 1000;
            for (let i = 0; i < 2; i++) at = wall - (wallClock(at) - at);
            return at;
        }).filter((at) => at <= now + 60000 && Math.abs(at - base) <= 18 * 3600 * 1000);
        options.sort((a, b) => Math.abs(a - base) - Math.abs(b - base));
        return options.length ? new Date(options[0]).toISOString() : undefined;
    }

    const api = { FIELDS, createStore, parseNumber, parseField, localHHMM, formatDone, resolveLocalTime };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.FuelSheetStore = api;
})(typeof window !== 'undefined' ? window : globalThis);
