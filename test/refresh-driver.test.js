'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRefreshDriver } = require('../public/refresh-driver.js');

// A fake clock: setInterval callbacks run when advance() passes their time.
function fakeTimers() {
    const timers = new Map();
    let next = 1;
    return {
        setInterval: (fn, ms) => { timers.set(next, { fn, ms }); return next++; },
        clearInterval: (id) => { timers.delete(id); },
        count: () => timers.size,
        // One second per step, like the page's 1 s countdown.
        async advance(seconds) {
            for (let i = 0; i < seconds; i++) {
                for (const t of [...timers.values()]) t.fn();
                await new Promise((r) => setImmediate(r));
            }
        }
    };
}

function setup({ hidden = false, refresh } = {}) {
    const clock = fakeTimers();
    const state = { hidden, refreshes: 0, ticks: [], paused: 0, resumed: 0 };
    const driver = createRefreshDriver({
        refresh: refresh || (async () => { state.refreshes++; }),
        seconds: 30,
        isHidden: () => state.hidden,
        setInterval: clock.setInterval,
        clearInterval: clock.clearInterval,
        onTick: (n) => state.ticks.push(n),
        onPause: () => { state.paused++; },
        onResume: () => { state.resumed++; }
    });
    return { clock, state, driver };
}

test('one refresh per 30 s from one timer', async () => {
    const { clock, state, driver } = setup();
    driver.start();
    assert.equal(clock.count(), 1);
    await clock.advance(29);
    assert.equal(state.refreshes, 0);
    await clock.advance(1);
    assert.equal(state.refreshes, 1);
    await clock.advance(60);
    assert.equal(state.refreshes, 3);
    assert.deepEqual(state.ticks.slice(0, 3), [29, 28, 27]);
    assert.equal(clock.count(), 1, 'never a second timer');
});

test('a tick during a slow refresh is skipped, not stacked', async () => {
    let release;
    let started = 0;
    const { clock, driver } = setup({ refresh: () => { started++; return new Promise((r) => { release = r; }); } });
    driver.start();
    await clock.advance(30);
    assert.equal(started, 1);
    await clock.advance(60); // two more cycles while the first is stuck
    assert.equal(started, 1);
    release();
    await clock.advance(30);
    assert.equal(started, 2);
});

test('Refresh now resets the countdown, and during a refresh it joins that one', async () => {
    const { clock, state, driver } = setup();
    driver.start();
    await clock.advance(20);
    await driver.refreshNow();
    assert.equal(state.refreshes, 1);
    await clock.advance(29);
    assert.equal(state.refreshes, 1, 'a full 30 s after the click');
    await clock.advance(1);
    assert.equal(state.refreshes, 2);

    let release;
    let started = 0;
    const slow = setup({ refresh: () => { started++; return new Promise((r) => { release = r; }); } });
    slow.driver.start();
    const a = slow.driver.refreshNow();
    const b = slow.driver.refreshNow();
    await new Promise((r) => setImmediate(r));
    assert.equal(started, 1);
    release();
    await Promise.all([a, b]);
    assert.equal(slow.clock.count(), 1);
});

test('hidden: no timers, no refreshes; visible: exactly one refresh and the countdown restarts', async () => {
    const { clock, state, driver } = setup();
    driver.start();
    await clock.advance(10);
    state.hidden = true;
    driver.onVisibility(true);
    assert.equal(state.paused, 1);
    assert.equal(clock.count(), 0);
    await clock.advance(600);
    assert.equal(state.refreshes, 0);

    state.hidden = false;
    await driver.onVisibility(false);
    assert.equal(state.resumed, 1);
    assert.equal(state.refreshes, 1, 'one catch-up');
    assert.equal(clock.count(), 1);
    await clock.advance(29);
    assert.equal(state.refreshes, 1);
    await clock.advance(1);
    assert.equal(state.refreshes, 2);
});

test('a refresh that ends while hidden does not restart the countdown', async () => {
    let release;
    const { clock, state, driver } = setup({ refresh: () => new Promise((r) => { release = r; }) });
    driver.start();
    await clock.advance(30);
    state.hidden = true;
    driver.onVisibility(true);
    release();
    await new Promise((r) => setImmediate(r));
    assert.equal(clock.count(), 0);
});

test('a page opened in a hidden tab starts no countdown until it is shown', async () => {
    const { clock, state, driver } = setup({ hidden: true });
    assert.equal(driver.onVisibility(false), undefined, 'not started yet: ignored');
    driver.start();
    assert.equal(clock.count(), 0);
    state.hidden = false;
    await driver.onVisibility(false);
    assert.equal(state.refreshes, 1);
    assert.equal(clock.count(), 1);
});

test('a refresh that throws does not stop the countdown', async () => {
    const { clock, driver } = setup({ refresh: async () => { throw new Error('boom'); } });
    driver.start();
    await clock.advance(30);
    await clock.advance(30);
    assert.equal(clock.count(), 1);
    assert.equal(driver.isRunning(), false);
});
