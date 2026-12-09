-- ROLLBACK for 2026-12-09-record-fuel-dispatches-set-based.sql.
-- Restores the body that is live today: the per-flight loop with the per-flight advisory lock and the tenant
-- time zone from app_setting 'timezone' (fbo-manager migration 20261204001200, B396). Same name and signature,
-- so no table or grant changes. Apply with the same procedure as the migration.
BEGIN;

-- Records one QT poll (p_dispatches is QT's raw Detail.Dispatches array): for each flight whose data differs from its
-- latest version, inserts the next version; returns every version of the flights passed, oldest first.
CREATE OR REPLACE FUNCTION public.record_fuel_dispatches(p_dispatches JSONB)
RETURNS SETOF fuel_dispatch_history
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    d       JSONB;
    v       fuel_dispatch_history%ROWTYPE;
    latest  fuel_dispatch_history%ROWTYPE;
    keys    TEXT[] := '{}';
    k       TEXT;
    tz      TEXT;
BEGIN
    -- The tenant's time zone (app_setting 'timezone', a JSON string holding an IANA zone name); QT reports local
    -- wall-clock times. No site default here: unset or invalid = UTC (the migration refuses to replace this function
    -- on a database that already holds dispatch history without the setting).
    SELECT btrim(s.value #>> '{}') INTO tz
    FROM app_setting s
    WHERE s.key = 'timezone' AND jsonb_typeof(s.value) = 'string'
      AND EXISTS (SELECT 1 FROM pg_timezone_names z WHERE z.name = btrim(s.value #>> '{}'));
    tz := COALESCE(tz, 'UTC');

    -- One lock per flight, all taken first and in sorted order (no lock-order deadlocks). They are
    -- released at the end of this call's transaction, after the new version is committed.
    FOR k IN
        SELECT DISTINCT COALESCE(NULLIF(e->>'FlightID', ''), NULLIF(e->>'TransactionID', '')) AS fk
        FROM jsonb_array_elements(COALESCE(p_dispatches, '[]'::jsonb)) e
        WHERE COALESCE(NULLIF(e->>'FlightID', ''), NULLIF(e->>'TransactionID', '')) IS NOT NULL
        ORDER BY 1
    LOOP
        PERFORM pg_advisory_xact_lock(hashtextextended('fuel_dispatch_history:' || k, 0));
    END LOOP;

    FOR d IN SELECT * FROM jsonb_array_elements(COALESCE(p_dispatches, '[]'::jsonb)) LOOP
        v := NULL;
        v.flight_key := COALESCE(NULLIF(d->>'FlightID', ''), NULLIF(d->>'TransactionID', ''));
        CONTINUE WHEN v.flight_key IS NULL;
        keys := keys || v.flight_key;

        v.transaction_id        := NULLIF(d->>'TransactionID', '');
        v.change_flags          := (d->>'ChangeFlags')::INTEGER;
        v.flight_number         := NULLIF(d->>'FlightNumber', '');
        v.tail_number           := NULLIF(UPPER(TRIM(d->>'TailNumber')), '');
        v.aircraft_type         := NULLIF(d->>'AircraftType', '');
        v.airline_icao_code     := NULLIF(d->>'AirlineIcaoCode', '');
        v.destination           := NULLIF(d->>'Destination', '');
        v.gate := CASE
            WHEN COALESCE(d->>'Gate', '') IN ('', '?') THEN NULL
            WHEN COALESCE(d->>'TerminalNumber', '') IN ('', '-', '?', '0') THEN d->>'Gate'
            ELSE (d->>'TerminalNumber') || (d->>'Gate')
        END;
        v.flight_status         := NULLIF(d->>'FlightStatus', '');
        v.quantity              := (d->>'Quantity')::NUMERIC;
        v.quantity_in_weight    := ROUND((d->>'QuantityInWeight')::NUMERIC);
        v.density               := (d->>'Density')::NUMERIC;
        v.transaction_status_id := (d->>'TransactionStatusID')::SMALLINT;
        v.arrival_date := CASE WHEN COALESCE(d->>'ArrivalDate', '') = '' OR d->>'ArrivalDate' LIKE '0001-01-01%' THEN NULL
            ELSE (d->>'ArrivalDate')::TIMESTAMP AT TIME ZONE tz END;
        v.departure_date := CASE WHEN COALESCE(d->>'DepartureDate', '') = '' OR d->>'DepartureDate' LIKE '0001-01-01%' THEN NULL
            ELSE (d->>'DepartureDate')::TIMESTAMP AT TIME ZONE tz END;

        SELECT * INTO latest FROM fuel_dispatch_history
        WHERE flight_key = v.flight_key ORDER BY version DESC LIMIT 1;

        IF FOUND AND (latest.transaction_id, latest.change_flags, latest.flight_number, latest.tail_number,
                      latest.aircraft_type, latest.airline_icao_code, latest.destination, latest.gate,
                      latest.flight_status, latest.quantity, latest.quantity_in_weight, latest.density,
                      latest.transaction_status_id, latest.arrival_date, latest.departure_date)
            IS NOT DISTINCT FROM
                     (v.transaction_id, v.change_flags, v.flight_number, v.tail_number,
                      v.aircraft_type, v.airline_icao_code, v.destination, v.gate,
                      v.flight_status, v.quantity, v.quantity_in_weight, v.density,
                      v.transaction_status_id, v.arrival_date, v.departure_date) THEN
            CONTINUE;
        END IF;

        INSERT INTO fuel_dispatch_history (
            flight_key, version, transaction_id, change_flags, flight_number, tail_number, aircraft_type,
            airline_icao_code, destination, gate, flight_status, quantity, quantity_in_weight, density,
            transaction_status_id, arrival_date, departure_date)
        VALUES (
            v.flight_key, COALESCE(latest.version, 0) + 1, v.transaction_id, v.change_flags, v.flight_number,
            v.tail_number, v.aircraft_type, v.airline_icao_code, v.destination, v.gate, v.flight_status,
            v.quantity, v.quantity_in_weight, v.density, v.transaction_status_id, v.arrival_date, v.departure_date)
        ON CONFLICT (flight_key, version) DO NOTHING;
    END LOOP;

    RETURN QUERY SELECT * FROM fuel_dispatch_history
        WHERE flight_key = ANY(keys) ORDER BY flight_key, version;
END;
$$;

-- Functions are executable by everyone by default; this one is server-only.
REVOKE ALL ON FUNCTION public.record_fuel_dispatches(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_fuel_dispatches(JSONB) TO service_role;

COMMIT;
