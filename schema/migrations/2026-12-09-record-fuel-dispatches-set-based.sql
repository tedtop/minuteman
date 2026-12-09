-- 2026-12-09: record_fuel_dispatches() runs a fixed number of queries per call, however many flights QT lists.
--
-- Before: a loop that did one SELECT per flight (latest version), then one INSERT per changed flight, then a
-- final SELECT of EVERY version of EVERY flight passed, on every dispatch refresh (every 30 s per open page,
-- plus fbo-manager's own poll). The loop's cost grew with the flights listed and the result with the history.
-- After: the latest version of every flight in the payload is read once and compared in one statement, all
-- changed flights are inserted by one INSERT ... SELECT, and the result holds only the flights that have more
-- than one version (see below).
--
-- Same name, signature, return type and grants as the live function, so CREATE OR REPLACE changes nothing else.
-- Incoming values are cast to the table's column types (varchar(n), numeric(10,2), numeric(6,4), integer), so
-- a value is compared as it would be stored.
-- Note: the explicit casts truncate text longer than the column (varchar(20)/(10)) silently, where the old loop's
-- assignment raised an error; QT's values are far shorter.
-- Unchanged on purpose: the tenant time zone is read from app_setting 'timezone' (unset or invalid = UTC), the
-- per-flight advisory locks are taken first in sorted order, a flight is keyed by FlightID else TransactionID,
-- and a version is written only when one of the 15 compared columns differs from the flight's latest version
-- (a flight listed twice in one payload is compared with the entry before it, as the loop did).
--
-- Return value: before, every version of every flight passed; now only the versions of flights that have a
-- version 2 or later, oldest first. Callers: Minuteman api/_dispatch_history.js feeds the rows to
-- changesFromVersions(), which only reports a change between two versions of one flight, so a flight with a
-- single version never produced anything. The result is identical for that caller. fbo-manager
-- (lib/dispatch-history.ts) ignores the result. Nothing else calls this function.
--
-- Rollback: 2026-12-09-record-fuel-dispatches-set-based.rollback.sql (the previous body).
-- Apply to live ONLY by the orchestrator, after review.
BEGIN;

CREATE OR REPLACE FUNCTION public.record_fuel_dispatches(p_dispatches JSONB)
RETURNS SETOF fuel_dispatch_history
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    tz      TEXT;
    keys    TEXT[];
    k       TEXT;
BEGIN
    -- The tenant's time zone (app_setting 'timezone', a JSON string holding an IANA zone name); QT reports local
    -- wall-clock times. Unset or invalid = UTC.
    SELECT btrim(s.value #>> '{}') INTO tz
    FROM app_setting s
    WHERE s.key = 'timezone' AND jsonb_typeof(s.value) = 'string'
      AND EXISTS (SELECT 1 FROM pg_timezone_names z WHERE z.name = btrim(s.value #>> '{}'));
    tz := COALESCE(tz, 'UTC');

    -- The flights in this payload.
    keys := ARRAY(
        SELECT DISTINCT COALESCE(NULLIF(e->>'FlightID', ''), NULLIF(e->>'TransactionID', ''))
        FROM jsonb_array_elements(COALESCE(p_dispatches, '[]'::jsonb)) e
        WHERE COALESCE(NULLIF(e->>'FlightID', ''), NULLIF(e->>'TransactionID', '')) IS NOT NULL
        ORDER BY 1);

    -- One lock per flight, all taken first in sorted order (no lock-order deadlocks). They are
    -- released at the end of this call's transaction, after the new versions are committed.
    FOR k IN SELECT DISTINCT unnest(keys) ORDER BY 1 LOOP
        PERFORM pg_advisory_xact_lock(hashtextextended('fuel_dispatch_history:' || k, 0));
    END LOOP;

    WITH parsed AS (
        SELECT e.ord,
               COALESCE(NULLIF(e.d->>'FlightID', ''), NULLIF(e.d->>'TransactionID', '')) AS flight_key,
               NULLIF(e.d->>'TransactionID', '')                       AS transaction_id,
               (e.d->>'ChangeFlags')::INTEGER                          AS change_flags,
               NULLIF(e.d->>'FlightNumber', '')::VARCHAR(20)              AS flight_number,
               NULLIF(UPPER(TRIM(e.d->>'TailNumber')), '')::VARCHAR(20)   AS tail_number,
               NULLIF(e.d->>'AircraftType', '')::VARCHAR(20)             AS aircraft_type,
               NULLIF(e.d->>'AirlineIcaoCode', '')::VARCHAR(10)          AS airline_icao_code,
               NULLIF(e.d->>'Destination', '')::VARCHAR(10)              AS destination,
               CASE
                   WHEN COALESCE(e.d->>'Gate', '') IN ('', '?') THEN NULL
                   WHEN COALESCE(e.d->>'TerminalNumber', '') IN ('', '-', '?', '0') THEN e.d->>'Gate'
                   ELSE (e.d->>'TerminalNumber') || (e.d->>'Gate')
               END::TEXT                                               AS gate,
               NULLIF(e.d->>'FlightStatus', '')                        AS flight_status,
               (e.d->>'Quantity')::DECIMAL(10,2)                  AS quantity,
               ROUND((e.d->>'QuantityInWeight')::NUMERIC)::INTEGER AS quantity_in_weight,
               (e.d->>'Density')::DECIMAL(6,4)                    AS density,
               (e.d->>'TransactionStatusID')::SMALLINT                 AS transaction_status_id,
               CASE WHEN COALESCE(e.d->>'ArrivalDate', '') = '' OR e.d->>'ArrivalDate' LIKE '0001-01-01%' THEN NULL
                    ELSE (e.d->>'ArrivalDate')::TIMESTAMP AT TIME ZONE tz END   AS arrival_date,
               CASE WHEN COALESCE(e.d->>'DepartureDate', '') = '' OR e.d->>'DepartureDate' LIKE '0001-01-01%' THEN NULL
                    ELSE (e.d->>'DepartureDate')::TIMESTAMP AT TIME ZONE tz END AS departure_date
        FROM jsonb_array_elements(COALESCE(p_dispatches, '[]'::jsonb)) WITH ORDINALITY AS e(d, ord)
    ),
    incoming AS (
        SELECT p.*,
               ROW(p.transaction_id, p.change_flags, p.flight_number, p.tail_number, p.aircraft_type,
                   p.airline_icao_code, p.destination, p.gate, p.flight_status, p.quantity,
                   p.quantity_in_weight, p.density, p.transaction_status_id, p.arrival_date,
                   p.departure_date) AS sig
        FROM parsed p
        WHERE p.flight_key IS NOT NULL
    ),
    -- The latest stored version of each flight in the payload: one index range read per flight on
    -- (flight_key, version), in one query.
    latest AS (
        SELECT DISTINCT ON (h.flight_key)
               h.flight_key, h.version,
               ROW(h.transaction_id, h.change_flags, h.flight_number, h.tail_number, h.aircraft_type,
                   h.airline_icao_code, h.destination, h.gate, h.flight_status, h.quantity,
                   h.quantity_in_weight, h.density, h.transaction_status_id, h.arrival_date,
                   h.departure_date) AS sig
        FROM fuel_dispatch_history h
        WHERE h.flight_key = ANY(keys)
        ORDER BY h.flight_key, h.version DESC
    ),
    compared AS (
        SELECT i.*,
               l.version AS base_version,
               CASE
                   WHEN row_number() OVER w = 1 THEN l.flight_key IS NULL OR l.sig IS DISTINCT FROM i.sig
                   ELSE lag(i.sig) OVER w IS DISTINCT FROM i.sig
               END AS changed
        FROM incoming i
        LEFT JOIN latest l ON l.flight_key = i.flight_key
        WINDOW w AS (PARTITION BY i.flight_key ORDER BY i.ord)
    ),
    numbered AS (
        SELECT c.*,
               COALESCE(c.base_version, 0)
                   + sum(c.changed::int) OVER (PARTITION BY c.flight_key ORDER BY c.ord) AS version
        FROM compared c
    )
    INSERT INTO fuel_dispatch_history (
        flight_key, version, transaction_id, change_flags, flight_number, tail_number, aircraft_type,
        airline_icao_code, destination, gate, flight_status, quantity, quantity_in_weight, density,
        transaction_status_id, arrival_date, departure_date)
    SELECT n.flight_key, n.version, n.transaction_id, n.change_flags, n.flight_number, n.tail_number,
           n.aircraft_type, n.airline_icao_code, n.destination, n.gate, n.flight_status, n.quantity,
           n.quantity_in_weight, n.density, n.transaction_status_id, n.arrival_date, n.departure_date
    FROM numbered n
    WHERE n.changed
    ORDER BY n.flight_key, n.version
    ON CONFLICT (flight_key, version) DO NOTHING;

    -- Only flights with more than one version: a flight with a single version has no change to show.
    RETURN QUERY
        SELECT h.* FROM fuel_dispatch_history h
        WHERE h.flight_key IN (
            SELECT h2.flight_key FROM fuel_dispatch_history h2
            WHERE h2.flight_key = ANY(keys) AND h2.version > 1)
        ORDER BY h.flight_key, h.version;
END;
$$;

-- Functions are executable by everyone by default; this one is server-only.
REVOKE ALL ON FUNCTION public.record_fuel_dispatches(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_fuel_dispatches(JSONB) TO service_role;

COMMIT;
