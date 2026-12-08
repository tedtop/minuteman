// The airline Fuel sheet, shared with fbo-manager through the airline_fuel_sheet table (fbo-manager owns
// the table and its migration). Writes go only through the save_airline_fuel_sheet() Postgres function,
// which changes just the fields it is given.
//
// GET  ?keys=<flight_key>,<flight_key>      -> { success, dbConnected, sheets: [row] }
// POST { flightKey, tailNumber, values }    -> { success, sheet }  saves the fields in values (null clears)
// POST { flightKey, values, fillOnly: true } -> { success, sheet }  the one-time upload of what browsers kept
//      before the table existed: tail from the flight's latest history row, only fields still empty.
//
// There is no login, so everything is validated and a save is only taken for a flight and tail that are in
// fuel_dispatch_history. Deliberately no CORS headers, and only JSON bodies: other sites can't write here
// from a visitor's browser.
const { createClient } = require('@supabase/supabase-js');

let supabase = null;
if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
    supabase = createClient(
        process.env.SUPABASE_URL,
        process.env.SUPABASE_SERVICE_ROLE_KEY
    );
}

const READING = { min: 0, max: 400000, integer: true };
// Same ranges as the database function, and as FIELDS in public/fuel-sheet-store.js (a test compares them).
const NUMBER_FIELDS = {
    wing_lbs: READING,
    before_left: READING, before_center: READING, before_right: READING,
    after_left: READING, after_center: READING, after_right: READING,
    density: { min: 5, max: 8 },
    truck_gallons: { min: 0, max: 60000 }
};
const COLUMNS = ['flight_key', 'tail_number', ...Object.keys(NUMBER_FIELDS), 'fueled_at', 'updated_at', 'updated_by_app'].join(', ');
const FLIGHT_KEY = /^[\w:.-]{1,64}$/;
const TAIL = /^[A-Z0-9-]{1,16}$/;
const ISO_INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;
const FUTURE_SLACK_MS = 5 * 60 * 1000;
const MAX_KEYS = 200;

// Database errors that mean "this value is not acceptable" rather than "the database is unavailable".
const isValueError = error => /^(22|23)/.test(error.code || '');

// { values } cleaned for the database function, or { error, field }.
function validate(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'values must be an object' };
    const values = {};
    for (const [field, value] of Object.entries(input)) {
        const rule = Object.hasOwn(NUMBER_FIELDS, field) ? NUMBER_FIELDS[field] : null;
        if (!rule && field !== 'fueled_at') return { error: 'Unknown field' };
        if (value === null) {
            values[field] = null;
        } else if (rule) {
            const ok = typeof value === 'number' && value >= rule.min && value <= rule.max
                && (!rule.integer || Number.isInteger(value));
            if (!ok) return { error: `${field} is out of range`, field };
            values[field] = value;
        } else {
            const at = typeof value === 'string' && ISO_INSTANT.test(value) ? Date.parse(value) : NaN;
            if (!(at >= Date.UTC(2000, 0, 1))) return { error: 'fueled_at is not a time', field };
            if (at > Date.now() + FUTURE_SLACK_MS) return { error: 'fueled_at is in the future', field };
            values[field] = new Date(at).toISOString();
        }
    }
    if (Object.keys(values).length === 0) return { error: 'Nothing to save' };
    return { values };
}

async function readSheets(req, res) {
    const keys = [...new Set(String(req.query.keys || '').split(',').filter(Boolean))];
    if (keys.length > MAX_KEYS || !keys.every(k => FLIGHT_KEY.test(k))) {
        return res.status(400).json({ success: false, error: 'Invalid keys' });
    }
    if (!supabase) return res.json({ success: true, dbConnected: false, sheets: [] });
    if (keys.length === 0) return res.json({ success: true, dbConnected: true, sheets: [] });

    const { data, error } = await supabase.from('airline_fuel_sheet').select(COLUMNS).in('flight_key', keys);
    if (error) {
        console.error('airline_fuel_sheet read error:', error.message);
        return res.json({ success: true, dbConnected: false, sheets: [] });
    }
    return res.json({ success: true, dbConnected: true, sheets: data || [] });
}

async function saveSheet(req, res) {
    const body = req.body;
    if (!body || typeof body !== 'object') return res.status(400).json({ success: false, error: 'JSON body required' });
    const fillOnly = body.fillOnly === true;
    const flightKey = typeof body.flightKey === 'string' ? body.flightKey : '';
    const tailNumber = typeof body.tailNumber === 'string' ? body.tailNumber.trim().toUpperCase() : '';
    if (!FLIGHT_KEY.test(flightKey)) return res.status(400).json({ success: false, error: 'Invalid flightKey' });
    if (!fillOnly && !TAIL.test(tailNumber)) return res.status(400).json({ success: false, error: 'Invalid tailNumber' });

    const checked = validate(body.values);
    if (checked.error) return res.status(400).json({ success: false, error: checked.error, field: checked.field });
    let { values } = checked;

    if (!supabase) return res.status(503).json({ success: false, error: 'No database' });

    let q = supabase.from('fuel_dispatch_history').select('tail_number, flight_number').eq('flight_key', flightKey);
    if (!fillOnly) q = q.eq('tail_number', tailNumber);
    const { data: history, error: historyError } = await q.order('version', { ascending: false }).limit(1);
    if (historyError) throw historyError;
    const flight = history && history[0];
    if (!flight || !flight.tail_number) return res.status(404).json({ success: false, error: 'Unknown flight or tail' });

    if (fillOnly) {
        const { data: existing, error } = await supabase.from('airline_fuel_sheet').select(COLUMNS)
            .eq('flight_key', flightKey).eq('tail_number', flight.tail_number).maybeSingle();
        if (error) throw error;
        values = Object.fromEntries(Object.entries(values).filter(([f, v]) => v !== null && (existing?.[f] ?? null) === null));
        if (Object.keys(values).length === 0) return res.json({ success: true, sheet: existing });
    }

    // The flight number comes from QT's own record, not from the caller.
    if (flight.flight_number) values.flight_number = flight.flight_number;

    const { data, error } = await supabase.rpc('save_airline_fuel_sheet', {
        p_flight_key: flightKey, p_tail_number: flight.tail_number, p_values: values, p_app: 'dashboard'
    });
    if (error) {
        if (!isValueError(error)) throw error;
        console.error('save_airline_fuel_sheet refused:', error.message);
        return res.status(400).json({ success: false, error: 'The database refused these values' });
    }
    return res.json({ success: true, sheet: Array.isArray(data) ? data[0] : data });
}

module.exports = async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    try {
        if (req.method === 'GET') return await readSheets(req, res);
        if (req.method === 'POST') return await saveSheet(req, res);
        return res.status(405).json({ success: false, error: 'Method not allowed' });
    } catch (error) {
        console.error('Fuel sheet error:', error.message);
        // The page keeps what was typed and tries again.
        return res.status(503).json({ success: false, error: 'Database unavailable' });
    }
};
