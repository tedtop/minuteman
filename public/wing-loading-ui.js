// Wing loading on the dispatch cards. The green fuel box shows the planned gate fuel split L wing /
// center / R wing, with arrows that move the per-wing figure in 50 lb steps. The "Fuel sheet" dialog is
// the airline's routine fuel service form, worked out for the fueler: type what each tank holds on arrival
// and every line to write on the sheet is filled in; type the gauges again after fueling and they are
// checked against the plan and the truck meter. Mirrors fbo-manager's wing-loading-panel.tsx, without its
// truck, initials and slip parts. The wing figure, everything typed on the sheet and the done time are one
// shared sheet per flight and tail (fuel-sheet-store.js): fbo-manager reads and writes the same values.
//
// The dispatch cards are rebuilt on every poll, so the dialog is one shared element outside them: its
// inputs survive a refresh, and an open dialog picks up a changed planned gate fuel from QT.
(function () {
    const WL = window.WingLoading;
    const FS = window.FuelSheetStore;
    if (!WL || !FS) return;

    const TANKS = [
        { key: 'left', label: 'L Wing' },
        { key: 'center', label: 'Center' },
        { key: 'right', label: 'R Wing' }
    ];

    const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const num = FS.parseNumber;
    const fmt = (n) => Math.round(n).toLocaleString();
    // Nov-Mar uses the placard's winter wing figure.
    const isWinter = () => [10, 11, 0, 1, 2].includes(new Date().getMonth());

    let dlg = null;
    // The open sheet: { id, tail, typeKey, plannedLbs, title }. invalid: fields holding something that can't
    // be saved. wingMaxTyped: the wing max was changed by hand, so it stops following the card.
    let ctx = null;
    const container = document.getElementById('dispatchContainer');

    const storage = (() => { try { return window.localStorage; } catch (e) { return null; } })();
    // Tabs of one browser share what is unsaved, so they take turns saving. A tab the phone has put to sleep
    // can sit on the lock: after 5 seconds, save anyway.
    function lock(fn) {
        if (!navigator.locks) return fn();
        const abort = new AbortController();
        let got = false;
        const timer = setTimeout(() => abort.abort(), 5000);
        return navigator.locks.request('fuelSheet', { signal: abort.signal }, () => {
            got = true;
            clearTimeout(timer);
            return fn();
        }).catch((e) => {
            clearTimeout(timer);
            if (got) throw e;
            return fn();
        });
    }
    const store = FS.createStore({ storage, fetch: (...args) => window.fetch(...args), onChange: showStored, lock });

    // Saves a moment after the last change.
    const SAVE_DELAY_MS = 800;
    let saveTimer = null;
    function saveSoon() {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(saveNow, SAVE_DELAY_MS);
    }
    function saveNow() {
        clearTimeout(saveTimer);
        store.flush();
    }

    // The fuel-type row for a dispatch: ADS-B's specific variant (B39M) when it is one we know, else QT's type.
    function fuelTypeFor(aircraftType, equipmentCode) {
        return WL.findFuelType(equipmentCode) || WL.findFuelTypeForQt(aircraftType);
    }

    const storedWing = (id, tail) => store.view(id, tail).wing_lbs ?? undefined;

    const typeByKey = (key) => WL.AIRCRAFT_FUEL_TYPES.find((t) => t.key === key);

    const splitText = (s) => `(${s.hasCenter ? `${s.left}/${s.center}/${s.right}` : `${s.left}/${s.right}`})`;

    // Inner HTML of the green fuel box for a known type: "18400 lbs ◀ (8650/1100/8650) ▶".
    function fuelBoxInner(fuelType, plannedLbs, id, tail) {
        const s = WL.cardSplit(fuelType, plannedLbs, storedWing(id, tail), isWinter());
        const label = s.hasCenter ? 'L wing / center / R wing, lbs' : 'L wing / R wing, lbs';
        const arrow = (dir, ch, enabled, what) => s.adjustable
            ? `<button type="button" class="wl-step" data-wl-step="${dir}" ${enabled ? '' : 'disabled'}
                       aria-label="${what} per wing (${WL.WING_STEP_LBS} lbs)">${ch}</button>`
            : '';
        return `<span class="wl-planned">${plannedLbs} lbs</span>
                <span class="wl-split-group">
                    ${arrow(-1, '&#9664;', s.canDecrease, 'Less')}
                    <span class="wl-split" title="${label}">${splitText(s)}</span>
                    ${arrow(1, '&#9654;', s.canIncrease, 'More')}
                </span>`;
    }

    const flightOf = (dispatch) => String(dispatch.FlightID || dispatch.TransactionID || '');
    const tailOf = (dispatch) => String(dispatch.TailNumber || '').trim().toUpperCase();

    function ctxAttrs(dispatch, k) {
        const title = [dispatch.FlightNumber, dispatch.TailNumber && `(${dispatch.TailNumber})`].filter(Boolean).join(' ');
        return `data-wl-id="${esc(flightOf(dispatch))}" data-wl-tail="${esc(tailOf(dispatch))}" data-wl-title="${esc(title)}"`
            + (k ? ` data-wl-type="${k.fuelType.key}" data-wl-planned="${k.plannedLbs}"` : '');
    }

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
        return `<div class="fuel-quantity wl-fuel" ${ctxAttrs(dispatch, k)}>${fuelBoxInner(k.fuelType, k.plannedLbs, flightOf(dispatch), tailOf(dispatch))}</div>`;
    }

    // "Done at 05:52" and, after a save that did not go through, "Not saved yet".
    function cardStatusHtml(id, tail) {
        const doneAt = store.view(id, tail).fueled_at;
        return (doneAt ? `<span class="wl-done">&#10003; Done at ${esc(FS.formatDone(doneAt))}</span>` : '')
            + (store.hasFailed(id, tail) ? '<span class="wl-unsaved">Not saved yet</span>' : '');
    }

    // The row under the fuel box: the "Fuel sheet" button (not for types we have no tank table for) and the
    // sheet's status, which can come from fbo-manager for any type.
    function cardHtml(dispatch, equipmentCode) {
        const k = known(dispatch, equipmentCode);
        return `<div class="wing-loading" ${ctxAttrs(dispatch, k)}>${k
            ? '<button type="button" class="wing-loading-btn">&#129518; Fuel sheet</button>' : ''
            }<span class="wl-card-status">${cardStatusHtml(flightOf(dispatch), tailOf(dispatch))}</span></div>`;
    }

    // The card's current wing figure (shared or default, clamped) for a .wl-fuel / .wing-loading element.
    function currentWing(el) {
        const fuelType = typeByKey(el.dataset.wlType);
        return WL.cardSplit(fuelType, Number(el.dataset.wlPlanned), storedWing(el.dataset.wlId, el.dataset.wlTail), isWinter()).wing;
    }

    function drawFuelBox(box) {
        box.innerHTML = fuelBoxInner(typeByKey(box.dataset.wlType), Number(box.dataset.wlPlanned), box.dataset.wlId, box.dataset.wlTail);
    }

    function step(btn) {
        const box = btn.closest('.wl-fuel');
        const { wlId: id, wlTail: tail } = box.dataset;
        const next = WL.stepWing(typeByKey(box.dataset.wlType), Number(box.dataset.wlPlanned), storedWing(id, tail), Number(btn.dataset.wlStep), isWinter());
        store.set(id, tail, 'wing_lbs', Math.floor(next));
        saveSoon();
        drawFuelBox(box);
        const again = box.querySelector(`.wl-step[data-wl-step="${btn.dataset.wlStep}"]`);
        if (again && !again.disabled) again.focus();
    }

    // Redraws what came from the store (a save went through or failed, or the other app changed something)
    // on the cards and the open sheet.
    function showStored() {
        if (!container) return;
        container.querySelectorAll('.wl-fuel').forEach((box) => {
            const shown = box.querySelector('.wl-split').textContent;
            const s = WL.cardSplit(typeByKey(box.dataset.wlType), Number(box.dataset.wlPlanned), storedWing(box.dataset.wlId, box.dataset.wlTail), isWinter());
            // Only when the figure moved: a redraw would take the focus off the arrows.
            if (shown !== splitText(s)) drawFuelBox(box);
        });
        container.querySelectorAll('.wing-loading').forEach((row) => {
            row.querySelector('.wl-card-status').innerHTML = cardStatusHtml(row.dataset.wlId, row.dataset.wlTail);
        });
        refresh(container);
    }

    // Tab (and the phone keyboard's next arrow) goes down the Before column, then down the After column,
    // not across the rows. Everything else in the dialog is numbered too, to keep its place around them.
    const TAB = { wingMax: 1, density: 2, before: 3, after: 3 + TANKS.length, truck: 3 + 2 * TANKS.length, done: 4 + 2 * TANKS.length, close: 5 + 2 * TANKS.length };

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
                    <label>lbs/gal <input id="wlDensity" data-field="density" tabindex="${TAB.density}" inputmode="decimal" style="width:58px" value="${WL.DEFAULT_DENSITY}"></label>
                </div>
                <table class="wl-table">
                    <thead><tr><th class="wl-left">Tank</th><th>Before</th><th>Desired</th><th>After</th></tr></thead>
                    <tbody id="wlRows"></tbody>
                </table>
                <div class="wl-lines" id="wlLines"></div>
                <div class="wl-done-row" id="wlDoneRow">
                    <button type="button" class="wl-btn wl-btn-main" id="wlMarkDone" tabindex="${TAB.done}">Mark done</button>
                    <span class="wl-muted" id="wlDoneHint"></span>
                    <b class="wl-ok" id="wlDoneAt"></b>
                    <button type="button" class="wl-btn" id="wlUndo" tabindex="${TAB.done}">Undo</button>
                    <button type="button" class="wl-btn" id="wlChangeTime" tabindex="${TAB.done}">Change time</button>
                    <span class="wl-time-edit" id="wlTimeEdit">
                        <input type="time" id="wlTime" tabindex="${TAB.done}" aria-label="Time fueled, KMSO local">
                        <button type="button" class="wl-btn" id="wlTimeSet" tabindex="${TAB.done}">Set</button>
                        <button type="button" class="wl-btn" id="wlTimeCancel" tabindex="${TAB.done}">Cancel</button>
                        <span class="wl-bad" id="wlTimeError"></span>
                    </span>
                </div>
                <p class="wl-save-state" id="wlSaveState" role="status"></p>
                <div class="wl-warnings" id="wlWarnings"></div>
                <p class="wl-note" id="wlUnverified"></p>
            </div>`;
        document.body.appendChild(dlg);

        const rows = dlg.querySelector('#wlRows');
        rows.innerHTML = TANKS.map((t, i) => `
            <tr data-tank="${t.key}">
                <td class="wl-left">${t.label}</td>
                <td><input class="wl-before" tabindex="${TAB.before + i}" data-tank="${t.key}" data-field="before_${t.key}" inputmode="numeric" placeholder="-" aria-label="${t.label} before, lbs"></td>
                <td class="wl-desired wl-bold"></td>
                <td><input class="wl-after" tabindex="${TAB.after + i}" data-tank="${t.key}" data-field="after_${t.key}" inputmode="numeric" placeholder="-" aria-label="${t.label} after, lbs"></td>
            </tr>`).join('') + `
            <tr class="wl-total"><td class="wl-left">Total</td><td id="wlBeforeTotal"></td><td class="wl-bold" id="wlAfterTotal"></td><td class="wl-bold" id="wlFinalTotal"></td></tr>`;

        dlg.querySelector('#wlLines').innerHTML = `
            <div class="wl-line"><span>Planned gate fuel</span><b id="wlPlanned"></b></div>
            <div class="wl-line"><span>Subtract before fuel total</span><b id="wlBeforeLine"></b></div>
            <div class="wl-line"><span>Equals pounds to add</span><b id="wlAddLine"></b></div>
            <div class="wl-line"><span>Divided by density</span><b id="wlDensityLine"></b></div>
            <div class="wl-line"><span>Calculated gallons to add</span><b id="wlGallons"></b></div>
            <div class="wl-line"><span>Subtract total gallons added (truck meter)</span>
                <input id="wlTruck" data-field="truck_gallons" tabindex="${TAB.truck}" inputmode="numeric" placeholder="gal" aria-label="Gallons added by the truck" style="width:70px"></div>
            <div class="wl-line"><span id="wlTolLabel"></span><span id="wlCheck"></span></div>
            <div class="wl-line wl-heading"><span>After fueling</span><span class="wl-muted" id="wlFinalHint">enter the After column</span></div>
            <div class="wl-line"><span>Final minus planned (lbs)</span><b id="wlFinalDiff"></b></div>
            <div class="wl-line"><span>Added by the gauges (lbs / gal)</span><b id="wlFinalAdded"></b></div>
            <div class="wl-line"><span>Gauges minus truck meter (gal)</span><b id="wlFinalMeter"></b></div>
            <div class="wl-line"><span>Wing difference (L - R, lbs)</span><b id="wlImbalance"></b></div>`;

        dlg.addEventListener('click', (e) => { if (e.target === dlg || e.target.closest('.wl-close')) close(); });
        document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && dlg.style.display !== 'none') close(); });
        dlg.addEventListener('input', (e) => {
            if (e.target.id === 'wlWingMax') ctx.wingMaxTyped = true;
            if (e.target.dataset.field) typed(e.target);
            render();
        });
        // A field skipped while it had the cursor catches up when the cursor leaves it.
        dlg.addEventListener('focusout', () => setTimeout(() => { if (isOpen()) { fillInputs(); render(); } }));

        const on = (id, fn) => dlg.querySelector('#' + id).addEventListener('click', () => { fn(); render(); });
        const setDone = (iso) => { store.set(ctx.id, ctx.tail, 'fueled_at', iso); ctx.editTime = false; saveNow(); showStored(); };
        on('wlMarkDone', () => {
            // A center tank left blank is empty: saved as a 0, so fbo-manager sees a complete sheet too.
            if (typeByKey(ctx.typeKey).centerLbs !== 0 && store.view(ctx.id, ctx.tail).after_center === null) {
                store.set(ctx.id, ctx.tail, 'after_center', 0);
            }
            setDone(new Date().toISOString());
        });
        on('wlUndo', () => setDone(null));
        on('wlChangeTime', () => {
            ctx.editTime = true;
            dlg.querySelector('#wlTime').value = FS.localHHMM(Date.parse(store.view(ctx.id, ctx.tail).fueled_at));
            dlg.querySelector('#wlTimeError').textContent = '';
        });
        on('wlTimeCancel', () => { ctx.editTime = false; });
        on('wlTimeSet', () => {
            const at = FS.resolveLocalTime(dlg.querySelector('#wlTime').value, store.view(ctx.id, ctx.tail).fueled_at);
            if (at) setDone(at);
            else dlg.querySelector('#wlTimeError').textContent = 'That time is in the future or not valid.';
        });
    }

    const isOpen = () => !!dlg && !!ctx && dlg.style.display !== 'none';

    function typed(input) {
        const { field } = input.dataset;
        const { value, invalid } = FS.parseField(field, input.value);
        if (invalid) {
            ctx.invalid.add(field);
            store.unset(ctx.id, ctx.tail, field);
        } else {
            ctx.invalid.delete(field);
            store.set(ctx.id, ctx.tail, field, value);
        }
        saveSoon();
    }

    // Puts the sheet's values in the boxes. Leaves alone the one being typed in and any holding something
    // that can't be saved; force (a sheet being opened) fills them all.
    function fillInputs(force) {
        const sheet = store.view(ctx.id, ctx.tail);
        dlg.querySelectorAll('input[data-field]').forEach((el) => {
            const { field } = el.dataset;
            if (!force && (el === document.activeElement || ctx.invalid.has(field))) return;
            const value = sheet[field] ?? (field === 'density' ? WL.DEFAULT_DENSITY : undefined);
            if (force || num(el.value) !== value) el.value = value ?? '';
        });
    }

    // Mark done / Done at, and whether everything typed is saved.
    function renderDone(hasCenter) {
        const $ = (id) => dlg.querySelector('#' + id);
        const show = (id, on) => { $(id).style.display = on ? '' : 'none'; };
        const sheet = store.view(ctx.id, ctx.tail);
        const done = sheet.fueled_at;
        if (!done) ctx.editTime = false;
        // Both wings are needed; a blank center counts as 0, but not one holding something unreadable.
        const missing = TANKS.filter((t) => (t.key === 'center'
            ? hasCenter && ctx.invalid.has('after_center')
            : sheet[`after_${t.key}`] === null || ctx.invalid.has(`after_${t.key}`)));
        $('wlMarkDone').disabled = missing.length > 0;
        $('wlDoneHint').textContent = missing.length
            ? `enter After: ${missing.map((t) => t.label).join(', ')}` : '';
        $('wlDoneAt').textContent = done ? `\u2713 Done at ${FS.formatDone(done)}` : '';
        show('wlMarkDone', !done);
        show('wlDoneHint', !done && missing.length);
        show('wlDoneAt', done);
        show('wlUndo', done && !ctx.editTime);
        show('wlChangeTime', done && !ctx.editTime);
        show('wlTimeEdit', done && ctx.editTime);

        const labels = { density: 'lbs/gal', truck_gallons: 'truck gallons' };
        const invalid = [...ctx.invalid].map((f) => labels[f] || f.replace('_', ' '));
        $('wlSaveState').textContent = [
            ctx.notice,
            invalid.length ? `Not saved, check: ${invalid.join(', ')}` : '',
            store.isPending(ctx.id, ctx.tail) ? 'Not saved yet' : ''
        ].filter(Boolean).join('. ');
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

        renderDone(r.hasCenter);

        $('wlWarnings').innerHTML = r.warnings.map((w) => `<p>${esc(w)}</p>`).join('');
        $('wlUnverified').textContent = fuelType.verified
            ? ''
            : 'Capacities for this type are not yet confirmed from a fuel sheet; check the wing max.';
    }

    // Starts showing a card's sheet: another flight's, or the same flight's after a tail swap.
    function load(el, notice) {
        ctx = { id: el.dataset.wlId, tail: el.dataset.wlTail, invalid: new Set(), notice };
        fillInputs(true);
        follow(el);
    }

    // Takes over the card's current planned fuel, aircraft type and wing figure.
    function follow(el) {
        ctx.typeKey = el.dataset.wlType;
        ctx.plannedLbs = Number(el.dataset.wlPlanned);
        ctx.title = el.dataset.wlTitle;
        const wingMax = dlg.querySelector('#wlWingMax');
        if (!ctx.wingMaxTyped && wingMax !== document.activeElement) wingMax.value = String(currentWing(el));
    }

    function open(el) {
        if (!dlg) buildDialog();
        load(el);
        dlg.style.display = 'flex';
        render();
    }

    function close() {
        if (!isOpen()) return;
        dlg.style.display = 'none';
        saveNow();
    }

    // Called after each poll rebuilds the cards, and when stored values change: an open dialog follows the
    // flight's card and the shared sheet.
    function refresh(cards) {
        if (!isOpen()) return;
        const el = Array.from(cards.querySelectorAll('.wing-loading')).find((e) => e.dataset.wlId === ctx.id);
        const hasType = !!(el && el.dataset.wlType);
        // A tail QT drops for a moment is not a swap.
        if (el && el.dataset.wlTail && el.dataset.wlTail !== ctx.tail) {
            // No planned fuel or tank table for the new tail yet, so no sheet to show. The page's own
            // tail change banner says why it closed.
            if (!hasType) { close(); return; }
            // A number half typed for the old tail must not go on in the new sheet.
            if (ctx.tail && dlg.contains(document.activeElement)) document.activeElement.blur();
            load(el, ctx.tail ? `Tail changed from ${ctx.tail} to ${el.dataset.wlTail}: this is a new sheet` : undefined);
        } else {
            if (hasType && el.dataset.wlTail === ctx.tail) follow(el);
            fillInputs();
        }
        render();
    }

    // Before the cards are drawn: a sheet started before QT had the tail goes with the tail.
    function adoptTails(dispatches) {
        dispatches.forEach((d) => store.adoptTail(flightOf(d), tailOf(d)));
    }

    // After every poll of the page: retry what is unsaved and read the other app's changes.
    function poll(dispatches) {
        const list = dispatches || [];
        return store.sync(list.map(flightOf), Object.fromEntries(list.map((d) => [flightOf(d), tailOf(d)])));
    }

    // One delegated listener on the dispatch container: the cards inside are rebuilt on every poll.
    if (container) {
        container.addEventListener('click', (e) => {
            const stepBtn = e.target.closest('.wl-step');
            if (stepBtn) { if (!stepBtn.disabled) step(stepBtn); return; }
            const btn = e.target.closest('.wing-loading-btn');
            if (btn) open(btn.closest('.wing-loading'));
        });
    }
    window.addEventListener('online', saveNow);
    const saveLeaving = () => { store.leave(); saveNow(); };
    window.addEventListener('pagehide', saveLeaving);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveLeaving(); });

    window.WingLoadingUI = { fuelBoxHtml, cardHtml, refresh, adoptTails, poll };
})();
