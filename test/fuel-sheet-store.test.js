'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { FIELDS, createStore, parseField, formatDone, resolveLocalTime } = require('../public/fuel-sheet-store.js');

// A localStorage, and a server that behaves like /api/fuel_sheet with one known tail per flight.
function setup({ local = {}, tails = { F1: 'N1', F2: 'N2' } } = {}) {
    const data = Object.fromEntries(Object.entries(local).map(([k, v]) => [k, JSON.stringify(v)]));
    const storage = { getItem: k => data[k] ?? null, setItem: (k, v) => { data[k] = v; } };
    const server = { rows: {}, posts: [], mode: 'up', hook: null };
    const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
    const put = (flight, tail, values) => {
        const k = `${flight}|${tail}`;
        server.rows[k] = { ...server.rows[k], flight_key: flight, tail_number: tail, ...values };
        return { ...server.rows[k] };
    };
    server.put = put;
    const fetch = async (url, options) => {
        if (server.mode === 'offline') throw new TypeError('Failed to fetch');
        if (server.mode === 'nodb') return options.method ? reply(503, { success: false }) : reply(200, { success: true, dbConnected: false, sheets: [] });
        if (!options.method) {
            const keys = url.split('keys=')[1].split(',');
            const sheets = Object.values(server.rows).filter(r => keys.includes(r.flight_key)).map(r => ({ ...r }));
            if (server.hook) await server.hook('read');
            return reply(200, { success: true, dbConnected: true, sheets });
        }
        const body = JSON.parse(options.body);
        server.posts.push(body);
        if (!tails[body.flightKey]) return reply(404, { success: false });
        if (server.refuse && server.refuse in body.values) return reply(400, { success: false, field: server.refuse });
        const tail = body.fillOnly ? tails[body.flightKey] : body.tailNumber;
        const now = server.rows[`${body.flightKey}|${tail}`] || {};
        const values = body.fillOnly ? Object.fromEntries(Object.entries(body.values).filter(([f]) => now[f] == null)) : body.values;
        const row = put(body.flightKey, tail, values);
        if (server.hook) await server.hook('save');
        return reply(200, { success: true, sheet: row });
    };
    // The clock the stores use for backoff; move clock.t to let a backoff pass.
    const clock = { t: 1e12 };
    const now = () => clock.t;
    return { data, storage, server, fetch, clock, open: () => createStore({ storage, fetch, now }), store: createStore({ storage, fetch, now }) };
}

const oldSheet = values => ({ sheet: { values }, t: 1 });

test('the page and the API agree on the fields and ranges', () => {
    const api = fs.readFileSync(path.join(__dirname, '../api/fuel_sheet.js'), 'utf8');
    const block = api.slice(api.indexOf('const READING'), api.indexOf('const COLUMNS'));
    assert.deepEqual(new Function(`${block}; return NUMBER_FIELDS;`)(), FIELDS);
});

test('parseField: blank is null, 0 is a reading, commas are fine, junk and out of range are invalid', () => {
    assert.deepEqual(parseField('before_left', ' '), { value: null });
    assert.deepEqual(parseField('before_left', '0'), { value: 0 });
    assert.deepEqual(parseField('before_left', '8,250'), { value: 8250 });
    assert.deepEqual(parseField('before_left', '8250.4'), { value: 8250 });
    assert.deepEqual(parseField('density', '6.75'), { value: 6.75 });
    for (const [f, v] of [['before_left', '-5'], ['before_left', '12x'], ['before_left', '400001'], ['density', '67'], ['truck_gallons', '.']]) {
        assert.deepEqual(parseField(f, v), { invalid: true }, `${f} ${v}`);
    }
});

test('only changed fields are sent, and a saved field is no longer pending', async () => {
    const { store, server } = setup();
    store.set('F1', 'N1', 'before_left', 4000);
    store.set('F1', 'N1', 'before_right', null); // already blank
    assert.equal(store.isPending('F1', 'N1'), true);
    await store.flush();
    assert.deepEqual(server.posts, [{ flightKey: 'F1', tailNumber: 'N1', values: { before_left: 4000 } }]);
    assert.equal(store.isPending('F1', 'N1'), false);
    await store.flush();
    assert.equal(server.posts.length, 1);
});

test('the other app\'s changes come in, but not over an unsaved field', async () => {
    const { store, server } = setup();
    server.put('F1', 'N1', { before_left: 1, before_right: 2 });
    server.refuse = 'before_left';
    store.set('F1', 'N1', 'before_left', 4000);
    await store.sync(['F1']);
    assert.equal(store.view('F1', 'N1').before_left, 4000);
    assert.equal(store.view('F1', 'N1').before_right, 2);
    assert.equal(store.hasFailed('F1', 'N1'), true);
});

test('offline: kept across a reload, then sent with the original done time', async () => {
    const s = setup();
    s.server.mode = 'offline';
    const tap = '2026-12-08T12:52:00.000Z';
    s.store.set('F1', 'N1', 'fueled_at', tap);
    await s.store.sync(['F1']);
    assert.equal(s.store.hasFailed('F1', 'N1'), true);

    const reloaded = s.open();
    assert.equal(reloaded.view('F1', 'N1').fueled_at, tap);
    s.server.mode = 'up';
    await reloaded.sync(['F1']);
    assert.equal(s.server.rows['F1|N1'].fueled_at, tap);
    assert.equal(reloaded.isPending('F1', 'N1'), false);
    assert.equal(reloaded.hasFailed('F1', 'N1'), false);
});

test('works from localStorage while the table is not there', async () => {
    const { store, server } = setup();
    server.mode = 'nodb';
    store.set('F1', 'N1', 'wing_lbs', 8600);
    await store.sync(['F1']);
    assert.equal(store.view('F1', 'N1').wing_lbs, 8600);
    assert.equal(store.isPending('F1', 'N1'), true);
});

test('typing on while a save is on its way keeps and then sends the newer value', async () => {
    const { store, server } = setup();
    store.set('F1', 'N1', 'before_left', 82);
    server.hook = async () => {
        server.hook = null;
        store.set('F1', 'N1', 'before_left', 8250);
        store.flush();
    };
    await store.flush();
    assert.deepEqual(server.posts.map(p => p.values.before_left), [82, 8250]);
    assert.equal(store.view('F1', 'N1').before_left, 8250);
    assert.equal(store.isPending('F1', 'N1'), false);
});

test('clearing a field while its save is on its way still clears it', async () => {
    const { store, server } = setup();
    store.set('F1', 'N1', 'before_left', 82);
    server.hook = async () => { server.hook = null; store.set('F1', 'N1', 'before_left', null); store.flush(); };
    await store.flush();
    assert.equal(server.rows['F1|N1'].before_left, null);
    assert.equal(store.view('F1', 'N1').before_left, null);
});

test('a read that started before a save does not bring back the old value', async () => {
    const { store, server } = setup();
    server.put('F1', 'N1', { before_left: 1 });
    server.hook = async () => { server.hook = null; store.set('F1', 'N1', 'before_left', 4000); await store.flush(); };
    await store.sync(['F1']);
    assert.equal(store.view('F1', 'N1').before_left, 4000);
});

test('one refused field does not hold back the others', async () => {
    const { store, server } = setup();
    server.refuse = 'fueled_at';
    store.set('F1', 'N1', 'after_left', 8000);
    store.set('F1', 'N1', 'fueled_at', '2026-12-08T12:52:00.000Z');
    await store.flush();
    assert.equal(server.rows['F1|N1'].after_left, 8000);
    assert.equal(store.isPending('F1', 'N1'), true);
    server.refuse = null;
    await store.flush();
    assert.equal(store.isPending('F1', 'N1'), false);
});

test('a tail swap starts a blank sheet; a sheet from before the tail was known moves to it', async () => {
    const { store, server } = setup();
    store.set('F1', 'N1', 'before_left', 4000);
    assert.equal(store.view('F1', 'N9').before_left, null);

    store.set('F2', '', 'wing_lbs', 8500);
    await store.flush();
    assert.equal(server.posts.some(p => p.flightKey === 'F2'), false, 'no tail, nothing to save to');
    store.adoptTail('F2', 'n2 ');
    await store.flush();
    assert.equal(server.rows['F2|N2'].wing_lbs, 8500);
});

const OLD = {
    'wingLoad.sheet.v1': {
        F1: oldSheet({ wlDensity: '6.79', wlTruck: '1200', 'wl-before-left': '0', 'wl-before-right': '4100', 'wl-after-left': '' }),
        GONE: oldSheet({ 'wl-before-left': '5' })
    },
    'wingLoad.adjustedWing.v1': { F1: { wing: 8600.5, t: 1 }, F2: { wing: 7000, t: 1 } }
};

test('old localStorage sheets are uploaded once, only into empty fields, and stay on disk', async () => {
    const s = setup({ local: OLD });
    s.server.put('F1', 'N1', { before_right: 9 });
    assert.equal(s.store.view('F1', 'N1').before_right, 4100, 'shown until uploaded');
    await s.store.sync(['F1', 'F2']);
    assert.deepEqual(s.server.posts.find(p => p.flightKey === 'F1'), {
        flightKey: 'F1', fillOnly: true, values: { truck_gallons: 1200, before_left: 0, before_right: 4100, wing_lbs: 8600 }
    });
    assert.equal(s.store.view('F1', 'N1').before_right, 9);
    assert.equal(s.store.view('F1', 'N1').before_left, 0);
    assert.equal(s.server.rows['F2|N2'].wing_lbs, 7000);

    const count = s.server.posts.length;
    await s.open().sync(['F1', 'F2']);
    // The flight the server did not know is asked about again after a reload; the others are done.
    assert.deepEqual(s.server.posts.slice(count).map(p => p.flightKey), ['GONE']);
    assert.deepEqual(JSON.parse(s.data['wingLoad.sheet.v1']), OLD['wingLoad.sheet.v1']);
});

test('old sheets wait for the database, and a field cleared meanwhile stays cleared', async () => {
    const s = setup({ local: OLD });
    s.server.mode = 'nodb';
    s.store.set('F1', 'N1', 'before_right', null);
    await s.store.sync(['F1']);
    assert.equal(s.store.view('F1', 'N1').before_right, null);
    s.server.mode = 'up';
    s.clock.t += 6 * 60000; // the failed save backed off
    await s.store.sync(['F1']);
    assert.equal(s.server.rows['F1|N1'].before_right, null);
    assert.equal(s.server.rows['F1|N1'].truck_gallons, 1200);
});

test('an old sheet whose flight has no tail yet is uploaded once it has one', async () => {
    const tails = {};
    const s = setup({ local: OLD, tails });
    s.store.set('F1', 'N1', 'before_right', null);
    await s.store.sync(['F1']);
    assert.equal(s.store.view('F1', 'N1').before_right, null);
    assert.equal(s.store.hasFailed('F1', 'N1'), true);
    tails.F1 = 'N1';
    await s.store.sync(['F1'], { F1: 'N1' }); // QT now shows the tail: asked again
    assert.equal(s.server.rows['F1|N1'].before_left, 0);
    assert.equal(s.store.view('F1', 'N1').before_right, null);
    assert.equal(s.store.isPending('F1', 'N1'), false);
});

test('what a tab with the old page adds after the upload is uploaded too', async () => {
    const s = setup({ local: OLD });
    await s.store.sync(['F1']);
    s.storage.setItem('wingLoad.sheet.v1', JSON.stringify({ F1: { t: Date.now() + 1000, sheet: { values: { 'wl-after-left': '8250' } } } }));
    await s.open().sync(['F1']);
    assert.equal(s.server.rows['F1|N1'].after_left, 8250);
});

test('leaving the page sends what is unsaved at once, except fields already on their way', async () => {
    const { store, server } = setup();
    store.set('F1', 'N1', 'after_left', 82);
    server.hook = async () => {
        server.hook = null;
        store.set('F1', 'N1', 'after_left', 8250);
        store.set('F1', 'N1', 'fueled_at', '2026-12-08T12:52:00.000Z');
        store.leave();
        store.leave();
        store.flush();
    };
    await store.flush();
    assert.deepEqual(server.posts.map(p => p.values), [
        { after_left: 82 }, { fueled_at: '2026-12-08T12:52:00.000Z' }, { after_left: 8250 }
    ]);
    assert.equal(store.isPending('F1', 'N1'), false);
});

test('two tabs taking turns: a half-typed value never lands after the finished one', async () => {
    const s = setup();
    let turn = Promise.resolve();
    const lock = fn => (turn = turn.then(fn));
    const tab = () => createStore({ storage: s.storage, fetch: s.fetch, lock });
    const [a, b] = [tab(), tab()];
    a.set('F1', 'N1', 'before_left', 82);
    let finish;
    s.server.hook = async () => { s.server.hook = null; a.set('F1', 'N1', 'before_left', 8250); finish = a.flush(); };
    await b.flush();
    await finish;
    assert.deepEqual(s.server.posts.map(p => p.values.before_left), [82, 8250]);
    assert.equal(a.isPending('F1', 'N1'), false);
});

test('no or full storage: values last as long as the page', async () => {
    for (const storage of [null, { getItem: () => null, setItem: () => { throw new Error('full'); } }]) {
        const store = createStore({ storage, fetch: async () => { throw new Error('offline'); } });
        store.set('F1', 'N1', 'before_left', 5);
        store.set('F1', 'N1', 'before_right', 6);
        await store.flush();
        assert.equal(store.view('F1', 'N1').before_left, 5);
        assert.equal(store.view('F1', 'N1').before_right, 6);
    }
});

test('done times read and resolve in KMSO local time', () => {
    const now = Date.parse('2026-12-08T13:00:00Z'); // 06:00 in Missoula
    assert.equal(formatDone('2026-12-08T12:52:00Z', now), '05:52');
    assert.equal(formatDone('2026-12-08T06:55:00Z', now), '23:55 (12/7)');
    const base = '2026-12-08T12:52:00Z';
    assert.equal(resolveLocalTime('05:40', base, now), '2026-12-08T12:40:00.000Z');
    assert.equal(resolveLocalTime('07:00', base, now), undefined, 'not yet');
    assert.equal(resolveLocalTime('23:55', '2026-12-08T07:10:00Z', now), '2026-12-08T06:55:00.000Z', 'just after midnight');
    assert.equal(resolveLocalTime('00:10', '2026-12-08T06:50:00Z', now), '2026-12-08T07:10:00.000Z');
    assert.equal(resolveLocalTime('05:40', '2026-07-08T11:52:00Z', now), '2026-07-08T11:40:00.000Z', 'summer time');
    assert.equal(resolveLocalTime('', base, now), undefined);
});

// ---- Backoff and 404s ----

// A store whose requests are counted, with a fixed "random" (0.5 = no jitter).
function counted(s, random = () => 0.5) {
    const c = { requests: 0, posts: () => s.server.posts.length };
    const fetch = async (...a) => { c.requests++; return s.fetch(...a); };
    c.store = createStore({ storage: s.storage, fetch, now: () => s.clock.t, random });
    return c;
}

test('a failed save backs off 30 s, 1 min, 2 min, 4 min, then 5 min; success starts over', async () => {
    const s = setup();
    const c = counted(s);
    c.store.set('F1', 'N1', 'before_left', 4000);
    s.server.mode = 'offline';
    for (const wait of [30000, 60000, 120000, 240000, 300000, 300000]) {
        c.requests = 0;
        await c.store.sync(['F1']);
        assert.equal(c.requests, 1, 'one save, no read');
        s.clock.t += wait - 1;
        await c.store.sync(['F1']);
        assert.equal(c.requests, 1, `still backing off ${wait - 1} ms later`);
        s.clock.t += 1;
    }
    s.server.mode = 'up';
    c.requests = 0;
    await c.store.sync(['F1']);
    assert.equal(s.server.rows['F1|N1'].before_left, 4000);
    // Saved: the next poll is not held back, and a new failure starts at 30 s again.
    c.store.set('F1', 'N1', 'before_right', 5);
    s.server.mode = 'offline';
    c.requests = 0;
    await c.store.sync(['F1']);
    s.clock.t += 30000;
    await c.store.sync(['F1']);
    assert.equal(c.requests, 2);
});

test('the wait is jittered by plus or minus 20 percent', async () => {
    for (const [random, wait] of [[0, 24000], [1, 36000]]) {
        const s = setup();
        const c = counted(s, () => random);
        c.store.set('F1', 'N1', 'before_left', 1);
        s.server.mode = 'offline';
        await c.store.sync(['F1']);
        c.requests = 0;
        s.clock.t += wait - 1;
        await c.store.sync(['F1']);
        assert.equal(c.requests, 0);
        s.clock.t += 1;
        await c.store.sync(['F1']);
        assert.equal(c.requests, 1);
    }
});

test('typing, going online and leaving the page still send during a backoff', async () => {
    const s = setup();
    const c = counted(s);
    c.store.set('F1', 'N1', 'before_left', 1);
    s.server.mode = 'offline';
    await c.store.sync(['F1']);
    s.server.mode = 'up';
    c.store.set('F1', 'N1', 'before_left', 2);
    await c.store.flush();
    assert.equal(s.server.rows['F1|N1'].before_left, 2);
    // ...and that success ends the backoff.
    c.store.set('F1', 'N1', 'before_right', 3);
    await c.store.sync(['F1']);
    assert.equal(s.server.rows['F1|N1'].before_right, 3);
});

test('saves never overlap: a poll during a save waits for it', async () => {
    const s = setup();
    let open = 0;
    let most = 0;
    const fetch = async (...a) => {
        if (a[1].method) { open++; most = Math.max(most, open); await new Promise((r) => setTimeout(r, 5)); }
        try { return await s.fetch(...a); } finally { if (a[1].method) open--; }
    };
    const store = createStore({ storage: s.storage, fetch, now: () => s.clock.t });
    store.set('F1', 'N1', 'before_left', 1);
    await Promise.all([store.sync(['F1']), store.sync(['F1']), store.flush()]);
    assert.equal(most, 1);
});

test('a flight the server answers 404 is not asked again until its values or its tail change', async () => {
    const s = setup({ local: OLD, tails: {} });
    const c = counted(s);
    const gone = () => s.server.posts.filter((p) => p.flightKey === 'GONE').length;
    await c.store.sync(['GONE', 'F1'], { GONE: 'N9' });
    assert.equal(gone(), 1);
    for (let i = 0; i < 3; i++) await c.store.sync(['GONE', 'F1'], { GONE: 'N9' });
    assert.equal(gone(), 1, 'not re-posted on later refreshes');
    await c.store.sync(['GONE', 'F1'], { GONE: 'N10' });
    assert.equal(gone(), 2, 'a new tail asks again');
    // Edited in another tab with the old page: its values changed.
    s.storage.setItem('wingLoad.sheet.v1', JSON.stringify({ ...OLD['wingLoad.sheet.v1'], GONE: { t: Date.now() + 1000, sheet: { values: { 'wl-before-left': '7' } } } }));
    await c.store.sync(['GONE', 'F1'], { GONE: 'N10' });
    assert.equal(gone(), 3, 'changed values ask again');
});

test('an unsaved value for a flight the server answers 404 is not re-sent until it changes', async () => {
    const s = setup({ tails: {} });
    const c = counted(s);
    c.store.set('F1', 'N1', 'before_left', 1);
    await c.store.sync(['F1']);
    await c.store.sync(['F1']);
    await c.store.sync(['F1']);
    assert.equal(s.server.posts.length, 1);
    assert.equal(c.store.hasFailed('F1', 'N1'), true, 'still shown as not saved');
    c.store.set('F1', 'N1', 'before_left', 2);
    await c.store.sync(['F1']);
    assert.equal(s.server.posts.length, 2);
});

test('a 404 is asked again after 5 minutes, not before', async () => {
    const s = setup({ tails: {} });
    const c = counted(s);
    c.store.set('F1', 'N1', 'before_left', 1);
    await c.store.sync(['F1']);
    assert.equal(s.server.posts.length, 1);
    s.clock.t += 5 * 60000 - 1;
    await c.store.sync(['F1']);
    assert.equal(s.server.posts.length, 1);
    s.clock.t += 1;
    await c.store.sync(['F1']);
    assert.equal(s.server.posts.length, 2);

    const o = setup({ local: OLD, tails: {} });
    const d = counted(o);
    const gone = () => o.server.posts.filter((p) => p.flightKey === 'GONE').length;
    await d.store.sync(['GONE']);
    o.clock.t += 5 * 60000 - 1;
    await d.store.sync(['GONE']);
    assert.equal(gone(), 1);
    o.clock.t += 1;
    await d.store.sync(['GONE']);
    assert.equal(gone(), 2);
});
