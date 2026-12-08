'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { invoke, loadModule, createFakeSupabase, silenceConsole, freezeTime } = require('./helpers');

const NOW = Date.UTC(2026, 11, 8, 13, 0, 0);
const KEY = 'd0112b35-25ed-f111-aeb0-a1df1271c4bc';
const eqs = call => Object.fromEntries(call.ops.filter(o => o.m === 'eq').map(o => o.args));

// history: rows newest first; sheet: the existing airline_fuel_sheet row.
function fakeDb({ history = [{ flight_key: KEY, tail_number: 'N66825', flight_number: 'UA1026' }], sheet = null, saveError = null } = {}) {
    return createFakeSupabase(call => {
        if (call.rpc) return saveError ? { data: null, error: saveError } : { data: { flight_key: KEY, ...call.rpcArgs.p_values }, error: null };
        if (call.table === 'fuel_dispatch_history') {
            const where = eqs(call);
            return { data: history.filter(h => Object.entries(where).every(([k, v]) => h[k] === v)).slice(0, 1), error: null };
        }
        return { data: call.has('maybeSingle') ? sheet : [sheet].filter(Boolean), error: null };
    });
}

function post(t, body, db) {
    freezeTime(t, NOW);
    silenceConsole(t);
    return invoke(loadModule(t, 'fuel_sheet.js', { supabase: db }), { method: 'POST', body });
}
const saved = db => db.calls.filter(c => c.rpc);
const save = (values, over) => ({ flightKey: KEY, tailNumber: 'N66825', values, ...over });

test('GET reads only the flights asked for', async t => {
    const db = fakeDb({ sheet: { flight_key: KEY } });
    const res = await invoke(loadModule(t, 'fuel_sheet.js', { supabase: db }), { query: { keys: `${KEY},${KEY},42` } });
    assert.deepEqual(res.body, { success: true, dbConnected: true, sheets: [{ flight_key: KEY }] });
    assert.equal(db.calls[0].table, 'airline_fuel_sheet');
    assert.deepEqual(db.calls[0].args('in'), ['flight_key', [KEY, '42']]);
    assert.equal(res.headers['Access-Control-Allow-Origin'], undefined);
});

test('GET refuses bad or too many keys, and needs no query for none', async t => {
    const db = fakeDb();
    const handler = loadModule(t, 'fuel_sheet.js', { supabase: db });
    assert.equal((await invoke(handler, { query: { keys: 'a b' } })).statusCode, 400);
    assert.equal((await invoke(handler, { query: { keys: Array.from({ length: 201 }, (_, i) => i).join(',') } })).statusCode, 400);
    assert.deepEqual((await invoke(handler, {})).body.sheets, []);
    assert.equal(db.calls.length, 0);
});

test('GET reports dbConnected: false without a database or table', async t => {
    silenceConsole(t);
    assert.equal((await invoke(loadModule(t, 'fuel_sheet.js'), { query: { keys: '1' } })).body.dbConnected, false);
    const db = createFakeSupabase(() => ({ data: null, error: { code: 'PGRST205', message: 'no table' } }));
    assert.equal((await invoke(loadModule(t, 'fuel_sheet.js', { supabase: db }), { query: { keys: '1' } })).body.dbConnected, false);
});

test('other methods get 405', async t => {
    assert.equal((await invoke(loadModule(t, 'fuel_sheet.js'), { method: 'DELETE' })).statusCode, 405);
});

test('a save goes through the database function with only the fields sent', async t => {
    const db = fakeDb();
    const res = await post(t, save({ before_left: 0, after_right: null, density: 6.75 }, { tailNumber: ' n66825 ' }), db);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.sheet.before_left, 0);
    assert.equal(saved(db)[0].rpc, 'save_airline_fuel_sheet');
    assert.deepEqual(saved(db)[0].rpcArgs, {
        p_flight_key: KEY, p_tail_number: 'N66825', p_app: 'dashboard',
        p_values: { before_left: 0, after_right: null, density: 6.75, flight_number: 'UA1026' }
    });
});

test('a flight or tail that is not in the history is refused', async t => {
    const db = fakeDb();
    assert.equal((await post(t, save({ before_left: 1 }, { flightKey: 'other' }), db)).statusCode, 404);
    assert.equal((await post(t, save({ before_left: 1 }, { tailNumber: 'N1' }), db)).statusCode, 404);
    assert.equal(saved(db).length, 0);
});

test('invalid saves are refused before the database is touched', async t => {
    const db = fakeDb();
    const bad = [
        undefined, 'text', save(undefined), save([]), save({}),
        save({ flight_number: 'UA1' }), save({ updated_at: null }), save({ constructor: 1 }),
        save({ before_left: -1 }), save({ before_left: 400001 }), save({ before_left: 1.5 }), save({ before_left: '1' }),
        save({ density: 4.9 }), save({ density: 8.1 }), save({ truck_gallons: 60001 }), save({ truck_gallons: NaN }),
        save({ fueled_at: 'yesterday' }), save({ fueled_at: 5 }), save({ fueled_at: '1999-01-01T00:00:00Z' }),
        save({ fueled_at: new Date(NOW + 5 * 60000 + 1).toISOString() }),
        save({ before_left: 1 }, { flightKey: 'a,b' }), save({ before_left: 1 }, { flightKey: 7 }),
        save({ before_left: 1 }, { tailNumber: '' }), save({ before_left: 1 }, { tailNumber: 'N1;--' })
    ];
    for (const body of bad) assert.equal((await post(t, body, db)).statusCode, 400, JSON.stringify(body));
    assert.equal(db.calls.length, 0);
    assert.equal((await post(t, save({ before_left: 1, density: 9 }), db)).body.field, 'density');
});

test('fueled_at: the tap time is kept, up to 5 minutes ahead; null undoes', async t => {
    const db = fakeDb();
    const tap = '2026-12-08T12:52:10.000Z';
    assert.equal((await post(t, save({ fueled_at: tap }), db)).statusCode, 200);
    assert.equal((await post(t, save({ fueled_at: new Date(NOW + 5 * 60000).toISOString() }), db)).statusCode, 200);
    assert.equal((await post(t, save({ fueled_at: null }), db)).statusCode, 200);
    assert.equal(saved(db)[0].rpcArgs.p_values.fueled_at, tap);
    assert.equal(saved(db)[2].rpcArgs.p_values.fueled_at, null);
});

test('fillOnly takes the latest tail and fills only empty fields (0 is not empty)', async t => {
    const db = fakeDb({
        history: [
            { flight_key: KEY, tail_number: 'N2', flight_number: 'UA1026' },
            { flight_key: KEY, tail_number: 'N1', flight_number: 'UA1026' }
        ],
        sheet: { flight_key: KEY, tail_number: 'N2', before_left: 0, before_right: null }
    });
    await post(t, { flightKey: KEY, fillOnly: true, values: { before_left: 4000, before_right: 4100 } }, db);
    assert.equal(saved(db)[0].rpcArgs.p_tail_number, 'N2');
    assert.deepEqual(saved(db)[0].rpcArgs.p_values, { before_right: 4100, flight_number: 'UA1026' });
});

test('fillOnly with nothing left to fill saves nothing', async t => {
    const sheet = { flight_key: KEY, tail_number: 'N66825', before_left: 1 };
    const db = fakeDb({ sheet });
    const res = await post(t, { flightKey: KEY, fillOnly: true, values: { before_left: 4000 } }, db);
    assert.deepEqual(res.body, { success: true, sheet });
    assert.equal(saved(db).length, 0);
});

test('a missing function or database is 503 (retry), a refused value is 400', async t => {
    const error = code => fakeDb({ saveError: { code, message: 'x' } });
    assert.equal((await post(t, save({ before_left: 1 }), error('PGRST202'))).statusCode, 503);
    assert.equal((await post(t, save({ before_left: 1 }), error('22023'))).statusCode, 400);
    assert.equal((await post(t, save({ before_left: 1 }), undefined)).statusCode, 503);
});
