// The one timer that refreshes the fuel dispatch page: a 1 s countdown that runs `refresh` every `seconds`.
//
//   - Never two refreshes at once: a tick (or a "Refresh now") while one is running does not start another.
//   - Nothing runs while the tab is hidden: onVisibility(true) stops the countdown, and onVisibility(false) does
//     exactly one refresh right away and then restarts the countdown. refreshNow() is that catch-up and also
//     the "Refresh now" button.
//
// Loads as a browser global (window.RefreshDriver) and as a CommonJS module for the node tests.
(function (root) {
    // opts: { refresh: () => Promise, seconds = 30, onTick(secondsLeft), onPause(), onResume(),
    //         isHidden = () => document.hidden, setInterval, clearInterval }
    function createRefreshDriver(opts) {
        const seconds = opts.seconds || 30;
        const isHidden = opts.isHidden || (() => document.hidden);
        const setTimer = opts.setInterval || ((fn, ms) => root.setInterval(fn, ms));
        const clearTimer = opts.clearInterval || ((id) => root.clearInterval(id));
        let timer = null;
        let remaining = seconds;
        let running = null;
        let started = false;

        // Starts a refresh unless one is already running (then that one is what the caller waits for).
        function run() {
            if (!running) {
                running = Promise.resolve()
                    .then(opts.refresh)
                    .catch(() => {})
                    .finally(() => { running = null; });
            }
            return running;
        }

        function stopCountdown() {
            if (timer !== null) clearTimer(timer);
            timer = null;
        }

        function startCountdown() {
            stopCountdown();
            remaining = seconds;
            timer = setTimer(() => {
                remaining--;
                if (opts.onTick) opts.onTick(remaining);
                if (remaining <= 0) {
                    remaining = seconds;
                    run();
                }
            }, 1000);
        }

        // Refresh now (or wait for the one running), then count down again, unless the tab was hidden meanwhile.
        async function refreshNow() {
            stopCountdown();
            remaining = seconds;
            await run();
            if (started && !isHidden()) startCountdown();
        }

        return {
            // The first refresh is the caller's; this starts the countdown after it.
            start() {
                started = true;
                if (!isHidden()) startCountdown();
            },
            refreshNow,
            // Call with document.hidden on every visibilitychange.
            onVisibility(hidden) {
                if (!started) return undefined;
                if (hidden) {
                    stopCountdown();
                    if (opts.onPause) opts.onPause();
                    return undefined;
                }
                if (opts.onResume) opts.onResume();
                return refreshNow();
            },
            isRunning: () => running !== null,
            isCounting: () => timer !== null
        };
    }

    const api = { createRefreshDriver };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.RefreshDriver = api;
})(typeof window !== 'undefined' ? window : globalThis);
