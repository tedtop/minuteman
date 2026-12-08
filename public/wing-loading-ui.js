// Wing loading on the dispatch cards. The green fuel box shows the planned gate fuel split L wing /
// center / R wing, with arrows that move the per-wing figure in 50 lb steps. The "Fuel sheet" dialog is
// the airline's routine fuel service form, worked out for the fueler: type what each tank holds on arrival
// and every line to write on the sheet is filled in; type the gauges again after fueling and they are
// checked against the plan and the truck meter. Mirrors fbo-manager's wing-loading-panel.tsx, without its
// truck, initials, slip and save parts. The adjusted wing figure and what was typed on the sheet are kept
// per flight in this browser's localStorage, nowhere else.
//
// The dispatch cards are rebuilt on every poll, so the dialog is one shared element outside them: its
// inputs survive a refresh, and an open dialog picks up a changed planned gate fuel from QT.
(function () {
    const WL = window.WingLoading;
    if (!WL) return;

    const TANKS = [
        { key: 'left', label: 'L Wing' },
        { key: 'center', label: 'Center' },
        { key: 'right', label: 'R Wing' }
    ];

    const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const num = (value) => {
        const n = Number.parseFloat(value);
        return Number.isFinite(n) && n >= 0 ? n : undefined;
    };
    const fmt = (n) => Math.round(n).toLocaleString();
    // Nov-Mar uses the placard's winter wing figure.
    const isWinter = () => [10, 11, 0, 1, 2].includes(new Date().getMonth());

    let dlg = null;
    let ctx = null; // { id, typeKey, plannedLbs, title }

    // The fuel-type row for a dispatch: ADS-B's specific variant (B39M) when it is one we know, else QT's type.
    function fuelTypeFor(aircraftType, equipmentCode) {
        return WL.findFuelType(equipmentCode) || WL.findFuelTypeForQt(aircraftType);
    }

    // Per flight, in this browser only: adjusted per-wing figures { [id]: { wing, t } } and what was typed
    // on the Fuel sheet { [id]: { sheet, t } } (the after readings come long after the before ones, with
    // other flights or a page reload in between). Entries older than three days are dropped on write.
    // Every access is guarded: storage can be missing or throw.
    const STORE_KEY = 'wingLoad.adjustedWing.v1';
    const SHEET_KEY = 'wingLoad.sheet.v1';
    const STORE_MAX_AGE_MS = 3 * 24 * 3600 * 1000;

    function readStore(key) {
        try {
            const v = JSON.parse(window.localStorage.getItem(key) || '{}');
            return v && typeof v === 'object' ? v : {};
        } catch (e) {
            return {};
        }
    }

    function storedWing(id) {
        if (!id) return undefined;
        const entry = readStore(STORE_KEY)[id];
        const n = entry && Number(entry.wing);
        return Number.isFinite(n) ? n : undefined;
    }

    function writeStore(key, id, value) {
        if (!id) return;
        try {
            const store = readStore(key);
            const now = Date.now();
            for (const k of Object.keys(store)) {
                if (!store[k] || !(now - store[k].t < STORE_MAX_AGE_MS)) delete store[k];
            }
            store[id] = { ...value, t: now };
            window.localStorage.setItem(key, JSON.stringify(store));
        } catch (e) {
            // Storage unavailable (private mode, blocked): a wing adjustment just lasts until the next
            // poll, and the sheet until another flight's is opened.
        }
    }

    const typeByKey = (key) => WL.AIRCRAFT_FUEL_TYPES.find((t) => t.key === key);

    // Inner HTML of the green fuel box for a known type: "18400 lbs ◀ (8650/1100/8650) ▶".
    function fuelBoxInner(fuelType, plannedLbs, id) {
        const s = WL.cardSplit(fuelType, plannedLbs, storedWing(id), isWinter());
        const split = s.hasCenter ? `${s.left}/${s.center}/${s.right}` : `${s.left}/${s.right}`;
        const label = s.hasCenter ? 'L wing / center / R wing, lbs' : 'L wing / R wing, lbs';
        const arrow = (dir, ch, enabled, what) => s.adjustable
            ? `<button type="button" class="wl-step" data-wl-step="${dir}" ${enabled ? '' : 'disabled'}
                       aria-label="${what} per wing (${WL.WING_STEP_LBS} lbs)">${ch}</button>`
            : '';
        return `<span class="wl-planned">${plannedLbs} lbs</span>
                <span class="wl-split-group">
                    ${arrow(-1, '&#9664;', s.canDecrease, 'Less')}
                    <span class="wl-split" title="${label}">(${split})</span>
                    ${arrow(1, '&#9654;', s.canIncrease, 'More')}
                </span>`;
    }

    const ctxAttrs = (dispatch, fuelType, plannedLbs) => {
        const id = dispatch.FlightID || dispatch.TransactionID || '';
        const title = [dispatch.FlightNumber, dispatch.TailNumber && `(${dispatch.TailNumber})`].filter(Boolean).join(' ');
        return { id, title, attrs: `data-wl-id="${esc(id)}" data-wl-type="${fuelType.key}" data-wl-planned="${plannedLbs}" data-wl-title="${esc(title)}"` };
    };

    function known(dispatch, equipmentCode) {
        const fuelType = fuelTypeFor(dispatch.AircraftType, equipmentCode);
        const plannedLbs = Number(dispatch.QuantityInWeight);
        return fuelType && plannedLbs > 0 ? { fuelType, plannedLbs } : null;
    }

    // The green fuel box with the wing split, or null for types we have no tank table for (the card then
    // keeps its plain "lbs (gal)" box).
    function fuelBoxHtml(dispatch, equipmentCode) {
        const k = known(dispatch, equipmentCode);
        if (!k) return null;
        const { id, attrs } = ctxAttrs(dispatch, k.fuelType, k.plannedLbs);
        return `<div class="fuel-quantity wl-fuel" ${attrs}>${fuelBoxInner(k.fuelType, k.plannedLbs, id)}</div>`;
    }

    // The "Fuel sheet" button row under the fuel box; '' for types we have no tank table for.
    function cardHtml(dispatch, equipmentCode) {
        const k = known(dispatch, equipmentCode);
        if (!k) return '';
        const { attrs } = ctxAttrs(dispatch, k.fuelType, k.plannedLbs);
        return `<div class="wing-loading" ${attrs}>
                    <button type="button" class="wing-loading-btn">&#129518; Fuel sheet</button>
                </div>`;
    }

    // The card's current wing figure (stored adjustment or default, clamped) for a .wl-fuel / .wing-loading element.
    function currentWing(el) {
        const fuelType = typeByKey(el.dataset.wlType);
        return WL.cardSplit(fuelType, Number(el.dataset.wlPlanned), storedWing(el.dataset.wlId), isWinter()).wing;
    }

    function step(btn) {
        const box = btn.closest('.wl-fuel');
        const fuelType = typeByKey(box.dataset.wlType);
        const planned = Number(box.dataset.wlPlanned);
        const winter = isWinter();
        const id = box.dataset.wlId;
        const next = WL.stepWing(fuelType, planned, storedWing(id), Number(btn.dataset.wlStep), winter);
        writeStore(STORE_KEY, id, { wing: next });
        box.innerHTML = fuelBoxInner(fuelType, planned, id);
        const again = box.querySelector(`.wl-step[data-wl-step="${btn.dataset.wlStep}"]`);
        if (again && !again.disabled) again.focus();
    }

    // Tab (and the phone keyboard's next arrow) goes down the Before column, then down the After column,
    // not across the rows. Everything else in the dialog is numbered too, to keep its place around them.
    const TAB = { wingMax: 1, density: 2, before: 3, after: 3 + TANKS.length, truck: 3 + 2 * TANKS.length, close: 4 + 2 * TANKS.length };

    function buildDialog() {
        dlg = document.createElement('div');
        dlg.className = 'wl-overlay';
        dlg.style.display = 'none';
        dlg.innerHTML = `
            <div class="wl-dialog" role="dialog" aria-modal="true" aria-labelledby="wlTitle">
                <button type="button" class="wl-close" tabindex="${TAB.close}" aria-label="Close">&times;</button>
                <h3 id="wlTitle"></h3>
                <p class="wl-desc">Type what each tank holds on arrival and again after fueling; write the bold numbers on the airline sheet.</p>
                <div class="wl-controls">
                    <span class="wl-type" id="wlType"></span>
                    <label>Wing max <input id="wlWingMax" tabindex="${TAB.wingMax}" inputmode="numeric" style="width:70px"></label>
                    <label>lbs/gal <input id="wlDensity" tabindex="${TAB.density}" inputmode="decimal" style="width:58px" value="${WL.DEFAULT_DENSITY}"></label>
                </div>
                <table class="wl-table">
                    <thead><tr><th class="wl-left">Tank</th><th>Before</th><th>Desired</th><th>After</th></tr></thead>
                    <tbody id="wlRows"></tbody>
                </table>
                <div class="wl-lines" id="wlLines"></div>
                <div class="wl-warnings" id="wlWarnings"></div>
                <p class="wl-note" id="wlUnverified"></p>
            </div>`;
        document.body.appendChild(dlg);

        const rows = dlg.querySelector('#wlRows');
        rows.innerHTML = TANKS.map((t, i) => `
            <tr data-tank="${t.key}">
                <td class="wl-left">${t.label}</td>
                <td><input class="wl-before" tabindex="${TAB.before + i}" data-tank="${t.key}" inputmode="numeric" placeholder="0" aria-label="${t.label} before, lbs"></td>
                <td class="wl-desired wl-bold"></td>
                <td><input class="wl-after" tabindex="${TAB.after + i}" data-tank="${t.key}" inputmode="numeric" placeholder="0" aria-label="${t.label} after, lbs"></td>
            </tr>`).join('') + `
            <tr class="wl-total"><td class="wl-left">Total</td><td id="wlBeforeTotal"></td><td class="wl-bold" id="wlAfterTotal"></td><td class="wl-bold" id="wlFinalTotal"></td></tr>`;

        dlg.querySelector('#wlLines').innerHTML = `
            <div class="wl-line"><span>Planned gate fuel</span><b id="wlPlanned"></b></div>
            <div class="wl-line"><span>Subtract before fuel total</span><b id="wlBeforeLine"></b></div>
            <div class="wl-line"><span>Equals pounds to add</span><b id="wlAddLine"></b></div>
            <div class="wl-line"><span>Divided by density</span><b id="wlDensityLine"></b></div>
            <div class="wl-line"><span>Calculated gallons to add</span><b id="wlGallons"></b></div>
            <div class="wl-line"><span>Subtract total gallons added (truck meter)</span>
                <input id="wlTruck" tabindex="${TAB.truck}" inputmode="numeric" placeholder="gal" aria-label="Gallons added by the truck" style="width:70px"></div>
            <div class="wl-line"><span id="wlTolLabel"></span><span id="wlCheck"></span></div>
            <div class="wl-line wl-heading"><span>After fueling</span><span class="wl-muted" id="wlFinalHint">enter the After column</span></div>
            <div class="wl-line"><span>Final minus planned (lbs)</span><b id="wlFinalDiff"></b></div>
            <div class="wl-line"><span>Added by the gauges (lbs / gal)</span><b id="wlFinalAdded"></b></div>
            <div class="wl-line"><span>Gauges minus truck meter (gal)</span><b id="wlFinalMeter"></b></div>
            <div class="wl-line"><span>Wing difference (L - R, lbs)</span><b id="wlImbalance"></b></div>`;

        dlg.addEventListener('click', (e) => { if (e.target === dlg || e.target.closest('.wl-close')) close(); });
        document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && dlg.style.display !== 'none') close(); });
        dlg.addEventListener('input', () => { saveSheet(); render(); });
    }

    // Everything typed on the sheet except the wing max, which always opens on the card's figure.
    const sheetInputs = () => Array.from(dlg.querySelectorAll('input:not(#wlWingMax)'));
    const inputKey = (el) => el.id || `${el.className}-${el.dataset.tank}`;

    function saveSheet() {
        const values = {};
        sheetInputs().forEach((el) => { values[inputKey(el)] = el.value; });
        writeStore(SHEET_KEY, ctx.id, { sheet: { values } });
    }

    const signed = (n) => (n > 0 ? '+' : '') + fmt(n);

    // Fills a result line, or hides the whole line when there is nothing to show yet.
    function setLine(el, text, ok) {
        el.parentElement.style.display = text === undefined ? 'none' : '';
        el.textContent = text ?? '';
        el.className = ok === undefined ? '' : ok ? 'wl-ok' : 'wl-bad';
    }

    function render() {
        if (!ctx) return;
        const $ = (id) => dlg.querySelector('#' + id);
        const fuelType = WL.AIRCRAFT_FUEL_TYPES.find((t) => t.key === ctx.typeKey);
        const winter = isWinter();
        $('wlTitle').textContent = 'Fuel sheet' + (ctx.title ? ': ' + ctx.title : '');
        $('wlType').textContent = fuelType.label;
        $('wlWingMax').placeholder = String(WL.defaultWingLbs(fuelType, winter));

        const readTanks = (cls) => Object.fromEntries(
            Array.from(dlg.querySelectorAll(cls), (el) => [el.dataset.tank, num(el.value)]));
        const beforeIn = readTanks('.wl-before');
        // The center row is hidden for a type with no center tank (a tail swap can change the type), so a
        // figure typed there earlier doesn't count.
        if (fuelType.centerLbs === 0) delete beforeIn.center;
        const r = WL.planWingLoad({
            capacity: fuelType,
            plannedLbs: ctx.plannedLbs,
            winter,
            density: num($('wlDensity').value),
            wingMaxLbs: num($('wlWingMax').value) ?? WL.defaultWingLbs(fuelType, winter),
            before: beforeIn
        });

        dlg.querySelectorAll('#wlRows tr[data-tank]').forEach((tr) => {
            const k = tr.dataset.tank;
            tr.style.display = k === 'center' && !r.hasCenter ? 'none' : '';
            tr.querySelector('.wl-desired').textContent = fmt(r.after[k]);
        });
        $('wlBeforeTotal').textContent = fmt(r.beforeTotalLbs);
        $('wlAfterTotal').textContent = fmt(r.totalAfterLbs);
        $('wlPlanned').textContent = fmt(r.plannedLbs);
        $('wlBeforeLine').textContent = fmt(r.beforeTotalLbs);
        $('wlAddLine').textContent = fmt(r.totalAddLbs);
        $('wlDensityLine').textContent = r.density;
        $('wlGallons').textContent = fmt(r.totalAddGallons);
        $('wlTolLabel').textContent = `Equals (tolerance +${WL.SHEET_TOLERANCE_GAL} / -${WL.SHEET_TOLERANCE_GAL})`;

        const truck = num($('wlTruck').value);
        const checkEl = $('wlCheck');
        if (truck === undefined) {
            checkEl.className = 'wl-muted';
            checkEl.textContent = 'enter truck gallons';
        } else {
            const c = WL.truckCheck(r.totalAddGallons, truck);
            checkEl.className = c.withinTolerance ? 'wl-ok' : 'wl-bad';
            checkEl.innerHTML = `<b>${c.difference} ${c.withinTolerance ? 'OK' : 'out of tolerance'}</b>`;
        }

        const f = WL.finalFueling({
            final: readTanks('.wl-after'),
            hasCenter: r.hasCenter,
            beforeTotalLbs: r.beforeTotalLbs,
            plannedLbs: r.plannedLbs,
            density: r.density,
            meterGallons: truck
        });
        $('wlFinalTotal').textContent = f.totalLbs === undefined ? '-' : fmt(f.totalLbs);
        $('wlFinalHint').style.display = f.complete ? 'none' : '';
        setLine($('wlFinalDiff'), f.complete ? `${signed(f.differenceLbs)} ${f.withinTolerance ? 'OK' : 'out of tolerance'}` : undefined, f.withinTolerance);
        setLine($('wlFinalAdded'), f.complete ? `${fmt(f.addedLbs)} / ${fmt(f.addedGallons)}` : undefined);
        setLine($('wlFinalMeter'), f.meterDifferenceGallons === undefined
            ? undefined
            : `${signed(f.meterDifferenceGallons)} ${f.meterWithinTolerance ? 'OK' : 'check'}`, f.meterWithinTolerance);
        setLine($('wlImbalance'), f.imbalanceLbs === undefined ? undefined : signed(f.imbalanceLbs));

        $('wlWarnings').innerHTML = r.warnings.map((w) => `<p>${esc(w)}</p>`).join('');
        $('wlUnverified').textContent = fuelType.verified
            ? ''
            : 'Capacities for this type are not yet confirmed from a fuel sheet; check the wing max.';
    }

    function open(el) {
        if (!dlg) buildDialog();
        // Keep what was typed when the same flight is reopened; another one starts from what was typed
        // for it earlier, or clean.
        if (!ctx || ctx.id !== el.dataset.wlId) {
            const id = el.dataset.wlId;
            const sheet = (id && readStore(SHEET_KEY)[id]?.sheet) || {};
            sheetInputs().forEach((i) => {
                i.value = sheet.values?.[inputKey(i)] ?? (i.id === 'wlDensity' ? WL.DEFAULT_DENSITY : '');
            });
            ctx = { id };
        }
        ctx.typeKey = el.dataset.wlType;
        ctx.plannedLbs = Number(el.dataset.wlPlanned);
        ctx.title = el.dataset.wlTitle;
        // Open on the card's current (possibly adjusted) wing figure as the wing max.
        dlg.querySelector('#wlWingMax').value = String(currentWing(el));
        dlg.style.display = 'flex';
        render();
    }

    function close() { if (dlg) dlg.style.display = 'none'; }

    // Called after each poll rebuilds the cards: an open dialog follows the flight's current
    // planned fuel and aircraft type.
    function refresh(container) {
        if (!dlg || !ctx || dlg.style.display === 'none') return;
        const el = Array.from(container.querySelectorAll('.wing-loading')).find((e) => e.dataset.wlId === ctx.id);
        if (el) { ctx.plannedLbs = Number(el.dataset.wlPlanned); ctx.typeKey = el.dataset.wlType; render(); }
    }

    // One delegated listener on the dispatch container: the cards inside are rebuilt on every poll.
    const container = document.getElementById('dispatchContainer');
    if (container) {
        container.addEventListener('click', (e) => {
            const stepBtn = e.target.closest('.wl-step');
            if (stepBtn) { if (!stepBtn.disabled) step(stepBtn); return; }
            const btn = e.target.closest('.wing-loading-btn');
            if (btn) open(btn.closest('.wing-loading'));
        });
    }

    window.WingLoadingUI = { fuelBoxHtml, cardHtml, refresh };
})();
