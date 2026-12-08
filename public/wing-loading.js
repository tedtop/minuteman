// Wing loading: how a planned gate fuel splits across the left wing, right wing and (where the type
// has one) center tank. Airline practice, as on United's routine fuel service form: the wings are
// filled evenly to their maximum and only what is left goes in the center tank.
//
// Port of fbo-manager's frontend/lib/wing-loading.ts - keep the two in step. Loads as a browser global
// (window.WingLoading) and as a CommonJS module for the node tests.
(function (root) {
    // Wing numbers are the MAI ramp placard (May 2025). Center tanks are published figures at 6.7 lbs/gal
    // except where marked verified: confirm each against a real fuel sheet and correct it here.
    // wingLbs: max per wing tank, lbs (summer). wingWinterLbs: winter max where it differs.
    // defaultWingLbs: the wing figure the line actually loads to, all year, where that differs from the
    // placard (737s: 8650, the ramp's choice over 8600 summer / 8800 winter). It sets the card split and
    // the Fuel sheet's default wing max; the placard stays the hard limit for overflow.
    // centerLbs: 0 = no center tank; undefined = unknown (no overflow check). verified: confirmed from the
    // ramp placard or a real fuel sheet. icao: the ICAO Doc 8643 designators the row covers (what the tail
    // lookup returns); QT's own type codes are mapped separately in QT_AIRCRAFT_TYPES below.
    const AIRCRAFT_FUEL_TYPES = [
        { key: 'b737max9', label: 'B737 MAX 9', icao: ['B39M'], wingLbs: 8600, wingWinterLbs: 8800, defaultWingLbs: 8650, centerLbs: 28800, verified: false },
        { key: 'b737ng', label: 'B737-800/900', icao: ['B737', 'B738', 'B739'], wingLbs: 8600, wingWinterLbs: 8800, defaultWingLbs: 8650, centerLbs: 28800, verified: false },
        { key: 'a320', label: 'A319/A320', icao: ['A319', 'A320'], wingLbs: 14000, verified: false },
        { key: 'e175', label: 'E175', icao: ['E75L', 'E75S'], wingLbs: 10390, centerLbs: 0, verified: true },
        { key: 'crj200', label: 'CRJ200', icao: ['CRJ2'], wingLbs: 4488, centerLbs: 4930, verified: true },
        { key: 'crj700', label: 'CRJ700/900', icao: ['CRJ7', 'CRJ9'], wingLbs: 7492, centerLbs: 4610, verified: true }
    ];

    const DEFAULT_DENSITY = 6.79;
    const SHEET_TOLERANCE_GAL = 75;
    const WING_STEP_LBS = 50;

    const normalise = (type) => type.toUpperCase().replace(/[\s\-_/]/g, '');
    const round = (n) => Math.round(n);

    // QT's own AircraftType codes -> fuel-type row key. QT sends airline-flavoured codes, not ICAO
    // designators, so they are only a fallback for when the tail lookup (/api/flight_track) has no ICAO
    // type. Codes seen in fuel_dispatch_history; ones not known for sure (OOC7, E7T, E70E) are left out
    // rather than guessed, and those cards keep the plain lbs (gal) box.
    const QT_AIRCRAFT_TYPES = {
        '737': 'b737ng', // UA; variant unknown, and MAX 9 / NG share wing and center figures
        '738K': 'b737ng', '738R': 'b737ng', '738M': 'b737ng', // AA 737-800s
        '319': 'a320', '320': 'a320', // UA
        'E7W': 'e175', 'E75': 'e175', // UA (United Express)
        'E75E': 'e175', 'E75S': 'e175' // AA (American Eagle)
    };

    // The fuel-type row for an ICAO designator (e.g. B39M, E75L), or undefined.
    function findFuelType(icao) {
        if (!icao) return undefined;
        const t = normalise(icao);
        return AIRCRAFT_FUEL_TYPES.find((entry) => entry.icao.includes(t));
    }

    // The fuel-type row for one of QT's AircraftType codes (e.g. 737, E7W), or undefined.
    function findFuelTypeForQt(qtType) {
        if (!qtType) return undefined;
        const key = QT_AIRCRAFT_TYPES[normalise(qtType)];
        return key ? AIRCRAFT_FUEL_TYPES.find((entry) => entry.key === key) : undefined;
    }

    // The placard wing max for the season.
    function placardWingLbs(capacity, winter) {
        return winter && capacity.wingWinterLbs ? capacity.wingWinterLbs : capacity.wingLbs;
    }

    // Hard ceiling for one wing: the placard, or the chosen default figure where that is higher
    // (8650 on a 737 sits above the 8600 summer placard by the ramp's own choice).
    function hardWingMaxLbs(capacity, winter) {
        return Math.max(placardWingLbs(capacity, winter), capacity.defaultWingLbs || 0);
    }

    // The wing figure a card starts from before anyone adjusts it.
    function defaultWingLbs(capacity, winter) {
        return capacity.defaultWingLbs ?? placardWingLbs(capacity, winter);
    }

    // Range the per-wing figure may take for a planned total, with center = planned - 2 x wing:
    // wing >= 0, wing <= the hard wing max, center >= 0 (wing <= planned/2) and, where the center tank's
    // size is known, center <= centerLbs (wing >= (planned - centerLbs) / 2). When the request cannot fit at
    // all, min collapses onto max so the wings stay full.
    function wingBounds(capacity, plannedLbs, winter) {
        const half = Math.max(0, plannedLbs) / 2;
        const max = Math.min(hardWingMaxLbs(capacity, winter), half);
        if (capacity.centerLbs === 0) return { min: max, max };
        const min = capacity.centerLbs === undefined ? 0 : Math.max(0, half - capacity.centerLbs / 2);
        return { min: Math.min(min, max), max };
    }

    function clampWing(capacity, plannedLbs, wingLbs, winter) {
        const { min, max } = wingBounds(capacity, plannedLbs, winter);
        const w = Number.isFinite(wingLbs) ? wingLbs : defaultWingLbs(capacity, winter);
        return Math.min(max, Math.max(min, w));
    }

    // One press of the card's arrow buttons: direction -1 / +1, step lbs per wing, clamped.
    function stepWing(capacity, plannedLbs, wingLbs, direction, winter, step = WING_STEP_LBS) {
        const current = clampWing(capacity, plannedLbs, wingLbs, winter);
        return clampWing(capacity, plannedLbs, current + Math.sign(direction) * step, winter);
    }

    // The card's L / center / R figures for a planned total and an (optional) adjusted wing figure.
    // Whole pounds: the wing is floored and the center takes the remainder, so the three always add up.
    function cardSplit(capacity, plannedLbs, wingLbs, winter) {
        const hasCenter = capacity.centerLbs !== 0;
        const { min, max } = wingBounds(capacity, plannedLbs, winter);
        const wing = Math.floor(clampWing(capacity, plannedLbs, wingLbs, winter));
        const center = hasCenter ? Math.max(0, Math.round(plannedLbs - 2 * wing)) : 0;
        return {
            left: wing,
            center,
            right: wing,
            wing,
            hasCenter,
            adjustable: hasCenter && max - min >= 1,
            canDecrease: hasCenter && wing > Math.ceil(min),
            canIncrease: hasCenter && wing < Math.floor(max)
        };
    }

    // input: { capacity, before?: {left,center,right}, plannedLbs, winter?, wingMaxLbs?, density? }
    function planWingLoad(input) {
        const density = input.density && input.density > 0 ? input.density : DEFAULT_DENSITY;
        const capacity = input.capacity;
        const b = input.before || {};
        const before = { left: b.left ?? 0, center: b.center ?? 0, right: b.right ?? 0 };
        const wingMax = input.wingMaxLbs ?? placardWingLbs(capacity, input.winter);
        const hasCenter = capacity.centerLbs !== 0;
        const warnings = [];
        const hardMax = hardWingMaxLbs(capacity, input.winter);
        if (wingMax > hardMax) {
            warnings.push(`Wing max ${round(wingMax).toLocaleString()} is over the ${hardMax.toLocaleString()} lb wing limit`);
        }

        const beforeTotal = before.left + before.center + before.right;
        const totalAfter = Math.max(input.plannedLbs, beforeTotal);

        // Wings take everything up to their max, evenly; the center tank only gets the rest.
        let center = hasCenter ? Math.max(before.center, totalAfter - 2 * wingMax) : 0;
        let wing = (totalAfter - center) / 2;
        if (wing > wingMax) {
            // No center tank (or none left to take it): the request does not fit.
            warnings.push(`Planned fuel is ${round(2 * (wing - wingMax))} lbs more than the wings can hold`);
            wing = wingMax;
        }
        if (hasCenter && capacity.centerLbs !== undefined && center > capacity.centerLbs) {
            warnings.push(`Center tank over its ${capacity.centerLbs.toLocaleString()} lb max by ${round(center - capacity.centerLbs)} lbs`);
            center = capacity.centerLbs;
        }

        const after = { left: wing, center, right: wing };
        const add = {
            left: after.left - before.left,
            center: after.center - before.center,
            right: after.right - before.right
        };
        if (add.left < 0 || add.right < 0 || add.center < 0) {
            warnings.push('A tank already holds more than it should end up with: balance or defuel needed');
        }

        const gal = (lbs) => lbs / density;
        const totalAdd = add.left + add.center + add.right;
        return {
            before,
            after,
            add,
            addGallons: { left: gal(add.left), center: gal(add.center), right: gal(add.right) },
            beforeTotalLbs: beforeTotal,
            plannedLbs: totalAfter,
            density,
            totalAddLbs: totalAdd,
            totalAddGallons: gal(totalAdd),
            totalAfterLbs: after.left + after.center + after.right,
            hasCenter,
            warnings
        };
    }

    // The truck-meter check at the bottom of the United sheet: calculated gallons minus gallons actually added.
    function truckCheck(calculatedGallons, truckGallons, tolerance = SHEET_TOLERANCE_GAL) {
        const difference = Math.round(calculatedGallons) - Math.round(truckGallons);
        return { difference, withinTolerance: Math.abs(difference) <= tolerance, tolerance };
    }

    // "After fueling" on the sheet: the tank gauges read once the uplift is done, compared with the plan
    // and with what the truck meter pumped. Port of fbo-manager's lib/final-fueling.ts (finalFueling).
    // input: { final: {left,center,right} (undefined = not read), hasCenter, beforeTotalLbs, plannedLbs,
    // density, meterGallons?, tolerance? }. totalLbs adds up whatever is read so far; the checks wait for
    // both wings. Unlike fbo-manager, an empty center counts as 0 (often it is, and the box says so).
    function finalFueling(input) {
        const { left, center, right } = input.final;
        const { hasCenter, beforeTotalLbs, plannedLbs, density, meterGallons, tolerance = SHEET_TOLERANCE_GAL } = input;
        const imbalanceLbs = left !== undefined && right !== undefined ? left - right : undefined;
        const read = [left, hasCenter ? center : undefined, right].filter((lbs) => lbs !== undefined);
        const totalLbs = read.length ? read.reduce((sum, lbs) => sum + lbs, 0) : undefined;
        if (imbalanceLbs === undefined) return { complete: false, totalLbs, imbalanceLbs };

        const gal = (lbs) => Math.round(lbs / density);
        const addedLbs = totalLbs - beforeTotalLbs;
        const addedGallons = gal(addedLbs);
        const meterDifferenceGallons = meterGallons === undefined ? undefined : addedGallons - Math.round(meterGallons);
        return {
            complete: true,
            totalLbs,
            differenceLbs: totalLbs - plannedLbs,
            withinTolerance: Math.abs(gal(plannedLbs) - gal(totalLbs)) <= tolerance,
            addedLbs,
            addedGallons,
            meterDifferenceGallons,
            meterWithinTolerance: meterDifferenceGallons === undefined ? undefined : Math.abs(meterDifferenceGallons) <= tolerance,
            imbalanceLbs
        };
    }

    const api = {
        AIRCRAFT_FUEL_TYPES, DEFAULT_DENSITY, SHEET_TOLERANCE_GAL, WING_STEP_LBS,
        findFuelType, findFuelTypeForQt, QT_AIRCRAFT_TYPES, placardWingLbs, hardWingMaxLbs, defaultWingLbs, wingBounds, clampWing, stepWing, cardSplit,
        planWingLoad, truckCheck, finalFueling
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.WingLoading = api;
})(typeof window !== 'undefined' ? window : globalThis);
