// The core: follows windows and the monitor layout, records where windows
// are per setup, and places windows on pins and remembered spots.
//
// A window is placed once when it opens, once each time the monitor
// layout settles, and when the user asks to put windows on their pins. A
// placed window, and after a layout change or on request also one that was
// already on its spot, is checked once it has settled on the shown
// workspace and placed again once if it is not on its spot. Apart from
// that it is never corrected: moves by the user, GNOME or other extensions
// are recorded, not undone. Where a window is is recorded only once it has
// settled after a placement or a monitor change (see maySave).

import {
    decideNewWindow, exactTitlePinsSkipped, pinsSharingPlace, planPins, planRestore,
} from '../lib/matching.js';
import {defaultSetupName} from '../lib/setup.js';
import {
    addClosedEntries, closeStaleOpenWindows, heldPinIds, newPinId, normalizeState, pruneState,
} from '../lib/state.js';
import {
    MonitorSettler, QuietTimer, RECORD_DEBOUNCE_MS, SAVE_DEBOUNCE_MS,
    TITLE_MAX_WAIT_MS, TITLE_QUIET_MS, maySave,
} from '../lib/timing.js';
import {readLayout, refreshWorkAreas} from './monitors.js';
import {shellInstanceId} from './store.js';
import {timers} from './timers.js';
import {
    applySpot, appNameOf, describeSpot, dropAllFollows, dropFollow, followUntilSettled, isSettled,
    isTrackable, readSpot, windowKey,
} from './windows.js';

function describeWindow(win) {
    return `${win.get_wm_class() ?? '?'} "${win.get_title() ?? ''}" (#${win.get_stable_sequence()})`;
}

/**
 * @typedef {object} Entry a window being followed
 * @property {Meta.Window} win
 * @property {string} key
 * @property {'waiting'|'tracked'} phase waiting: new, its title not settled
 *   yet and not placed; tracked: placed (or left alone) and recorded
 * @property {boolean} ready waiting window whose title settled while the
 *   monitor layout was changing
 * @property {boolean} grabbed the user moved or resized it before it was
 *   placed
 * @property {QuietTimer|null} waiter
 * @property {QuietTimer} recordTimer
 * @property {number[]} signalIds
 * @property {number} shownId
 */

export class Engine {
    /**
     * @param {object} args
     * @param {import('./store.js').Store} args.store
     * @param {import('./log.js').Logger} args.logger
     */
    constructor({store, logger}) {
        this._store = store;
        this._log = logger;
        /** @type {Map<string, Entry>} */
        this._windows = new Map();
        this._lastFocusedKey = null;
        this._globalSignals = [];
        /** Keys of the tracked windows bottom to top, taken before the
         * monitor layout changed; null when there is none. */
        this._stacking = null;
    }

    enable() {
        const instance = shellInstanceId();
        this._state = normalizeState(this._store.load());
        const sameInstance = this._state.shellInstance === instance;
        // Windows of an earlier shell process (before logout or reboot)
        // are gone; their sequence numbers mean nothing now.
        if (!sameInstance)
            closeStaleOpenWindows(this._state, Date.now());
        this._state.shellInstance = instance;
        const previousKey = this._state.lastSetupKey;

        this._settler = new MonitorSettler(timers, {
            onStart: () => this._onSettleStart(),
            onSettled: () => this._restore('monitor layout settled'),
        });
        this._saveTimer = new QuietTimer(timers, {
            quiet: SAVE_DEBOUNCE_MS,
            onDone: () => this._saveNow(),
        });

        this._layout = readLayout();
        const setup = this._registerSetup(this._layout);
        this._log.debug(`enabled in setup "${setup.name}" [${this._layout.key}]`);

        for (const win of global.display.list_all_windows())
            this._track(win, 'tracked');
        // Memory of windows from an earlier enable that are gone now, or
        // whose sequence number now belongs to another app.
        for (const [key, entry] of this._windows) {
            const mem = this._state.openWindows[key];
            if (mem?.wmClass && mem.wmClass !== entry.win.get_wm_class())
                this._state.openWindows[key] = this._newMemory(entry.win);
        }
        pruneState(this._state, {now: Date.now(), liveKeys: new Set(this._windows.keys())});

        const manager = global.backend.get_monitor_manager();
        this._connect(manager, 'monitors-changing', () => this._onMonitorsChanging());
        this._connect(manager, 'monitors-changed', () => this._settler.poke());
        this._connect(global.display, 'window-created', (_d, win) => this._track(win, 'waiting'));
        this._connect(global.display, 'workareas-changed', () => {
            if (!this._settler.settling)
                refreshWorkAreas(this._layout);
        });
        // A new window the user starts moving or resizing before it is
        // placed stays where the user puts it. A window the user grabs
        // before it has settled (see maySave) is not checked or placed
        // again, and is recorded from then on as usual.
        this._connect(global.display, 'grab-op-begin', (_d, win) => {
            if (!win)
                return;
            const entry = this._windows.get(windowKey(win));
            if (entry?.phase === 'waiting')
                entry.grabbed = true;
            dropFollow(win);
        });
        this._connect(global.display, 'notify::focus-window', () => {
            const win = global.display.focus_window;
            if (win && this._windows.has(windowKey(win)))
                this._lastFocusedKey = windowKey(win);
        });

        // The layout changed while the extension was off (it is off only
        // between sessions, or when it is turned off or updated).
        if (sameInstance && previousKey && previousKey !== this._layout.key)
            this._restore('setup changed while the extension was off');
        this._state.lastSetupKey = this._layout.key;
        this._saveSoon();
    }

    disable() {
        if (!this._settler.settling)
            this._snapshot('extension disabled');
        this._settler.cancel();
        this._stacking = null;
        for (const [object, id] of this._globalSignals)
            object.disconnect(id);
        this._globalSignals = [];
        this._saveNow();
        for (const entry of [...this._windows.values()])
            this._untrack(entry);
        dropAllFollows();
        this._saveTimer.cancel();
    }

    /**
     * Put a followed window on a spot. Until it has settled (moved, or on
     * a restore found already there, and not yet found on the spot by the
     * check), where the window is is not recorded, and its memory holds
     * the spot it was sent to: a window closed, or a layout change, before
     * it gets there keeps that spot. Once it is found on its spot it is
     * recorded as usual; when the check gives up, the memory keeps the
     * spot until the window changes again.
     *
     * @param {Entry} entry
     * @param {object} spot
     * @param {{checkAlreadyThere?: boolean}} [options] see applySpot
     */
    _apply(entry, spot, {checkAlreadyThere = false} = {}) {
        const result = applySpot(entry.win, spot, this._layout, {
            checkAlreadyThere,
            log: message => this._log.debug(message),
            onDone: outcome => {
                if (outcome === 'confirmed' && this._windows.get(entry.key) === entry)
                    this._recordSoon(entry);
            },
        });
        if (!isSettled(entry.win)) {
            const mem = this._memoryOf(entry);
            const setupKey = this._layout.key;
            // A pin or closed window's spot; a remembered spot is already there.
            if (mem.spots[setupKey] !== spot) {
                const {monitor, workspace, rect, maximized, fullscreen} = spot;
                mem.spots[setupKey] = {
                    monitor, workspace, rect: {...rect}, maximized, fullscreen, at: Date.now(),
                };
            }
        }
        return result;
    }

    // --- Following windows -------------------------------------------------

    _connect(object, signal, handler) {
        this._globalSignals.push([object, object.connect(signal, handler)]);
    }

    _newMemory(win) {
        return {
            wmClass: win.get_wm_class(),
            title: win.get_title(),
            lastSeen: Date.now(),
            spots: {},
            pins: {},
        };
    }

    _memoryOf(entry) {
        let mem = this._state.openWindows[entry.key];
        if (!mem) {
            mem = this._newMemory(entry.win);
            this._state.openWindows[entry.key] = mem;
        }
        return mem;
    }

    /**
     * Start following a window. 'waiting' is for new windows: they are
     * placed once their title has settled after they are first shown.
     */
    _track(win, phase) {
        if (!isTrackable(win))
            return null;
        const key = windowKey(win);
        if (this._windows.has(key))
            return this._windows.get(key);

        /** @type {Entry} */
        const entry = {
            win, key, phase, ready: false, grabbed: false, waiter: null, shownId: 0,
        };
        entry.recordTimer = new QuietTimer(timers, {
            quiet: RECORD_DEBOUNCE_MS,
            onDone: () => this._record(entry),
        });
        const recordSoon = () => this._recordSoon(entry);
        entry.signalIds = [
            win.connect('position-changed', recordSoon),
            win.connect('size-changed', recordSoon),
            win.connect('workspace-changed', recordSoon),
            win.connect('notify::maximized-horizontally', recordSoon),
            win.connect('notify::maximized-vertically', recordSoon),
            win.connect('notify::fullscreen', recordSoon),
            win.connect('notify::title', () => {
                if (entry.waiter?.active)
                    entry.waiter.poke();
            }),
            win.connect('unmanaging', () => this._onUnmanaging(entry)),
        ];
        if (phase === 'waiting') {
            entry.waiter = new QuietTimer(timers, {
                quiet: TITLE_QUIET_MS,
                max: TITLE_MAX_WAIT_MS,
                onDone: () => this._onTitleSettled(entry),
            });
            entry.shownId = win.connect('shown', () => {
                win.disconnect(entry.shownId);
                entry.shownId = 0;
                entry.waiter.poke();
            });
        }
        this._windows.set(key, entry);
        this._memoryOf(entry);
        return entry;
    }

    _untrack(entry) {
        entry.waiter?.cancel();
        entry.recordTimer.cancel();
        dropFollow(entry.win);
        for (const id of entry.signalIds)
            entry.win.disconnect(id);
        if (entry.shownId)
            entry.win.disconnect(entry.shownId);
        this._windows.delete(entry.key);
    }

    _liveKeys() {
        return new Set(this._windows.keys());
    }

    _trackedEntries() {
        return [...this._windows.values()]
            .filter(e => e.phase === 'tracked')
            .sort((a, b) => a.win.get_stable_sequence() - b.win.get_stable_sequence());
    }

    // --- Recording ------------------------------------------------------------

    /** Whether where the window is may be recorded now (see maySave). */
    _maySave(entry) {
        return maySave({
            tracked: entry.phase === 'tracked',
            layoutChanging: this._settler.settling,
            settled: isSettled(entry.win),
        });
    }

    _recordSoon(entry) {
        if (this._maySave(entry))
            entry.recordTimer.poke();
    }

    /**
     * Record where the window is now, for the current setup, if it may be
     * (see _maySave): after a move, in the snapshot before a layout
     * change, and when it closes.
     */
    _record(entry) {
        if (!this._maySave(entry))
            return;
        const mem = this._memoryOf(entry);
        const setupKey = this._layout.key;
        const previous = mem.spots[setupKey] ?? null;
        const spot = readSpot(entry.win, this._layout, previous);
        if (!spot)
            return;
        mem.spots[setupKey] = {...spot, at: Date.now()};
        mem.wmClass = entry.win.get_wm_class();
        mem.title = entry.win.get_title();
        mem.lastSeen = Date.now();
        this._log.debug(`recorded ${describeWindow(entry.win)} at ${describeSpot(spot, this._layout)}`);
        this._saveSoon();
    }

    /** Record all windows at once, using the layout they are placed on. */
    _snapshot(reason) {
        this._log.debug(`recording all windows (${reason})`);
        for (const entry of this._trackedEntries()) {
            entry.recordTimer.cancel();
            this._record(entry);
        }
    }

    // --- Monitor layout changes ---------------------------------------------

    // Mutter emits monitors-changing after it has worked out the new layout
    // but before it moves windows off monitors that are gone, so this is
    // the last moment the windows are where the user had them.
    _onMonitorsChanging() {
        if (!this._settler.settling) {
            this._snapshot('monitor layout about to change');
            // Which window is on top of which, bottom first.
            this._stacking = global.display.sort_windows_by_stacking(
                this._trackedEntries().map(entry => entry.win)).map(windowKey);
        }
        this._settler.poke();
    }

    _onSettleStart() {
        this._log.debug('monitor layout changing; recording paused');
        for (const entry of this._windows.values())
            entry.recordTimer.cancel();
        // Follows check windows against spots of the layout that is going
        // away; the restore after the change follows windows for the new
        // one.
        dropAllFollows();
    }

    /**
     * Put open windows back where they were in the current setup, and
     * pinned windows on their pins. Windows already there are checked
     * like moved ones (see applySpot's checkAlreadyThere).
     */
    _restore(reason) {
        const oldKey = this._layout.key;
        this._layout = readLayout();
        const setupKey = this._layout.key;
        const setup = this._registerSetup(this._layout);
        this._log.debug(`${reason}: ${oldKey === setupKey ? 'still in' : 'switched to'} ` +
            `setup "${setup.name}" [${setupKey}]`);

        const entries = this._trackedEntries();
        const windows = this._planWindows(entries, setupKey);
        const plan = planRestore(windows, this._pinsFor(setupKey));
        for (const item of plan) {
            this._placePlanned(this._windows.get(item.key), item.spot, item.pin ?? null,
                item.kind === 'pin' ? 'its pin' : 'where it was last in this setup');
        }
        const placed = new Set(plan.map(item => item.key));
        this._restoreStacking(placed);
        const taken = new Set([...plan.filter(item => item.pin).map(item => item.pin.id),
            ...windows.map(w => w.heldPinId).filter(Boolean)]);
        this._logExactTitleSkipsOf(entries, placed, taken);
        this._log.debug(`${entries.length - plan.length} window(s) without a spot in this setup left alone`);

        // New windows whose title settled while the layout was changing.
        for (const entry of [...this._windows.values()]) {
            if (entry.phase === 'waiting' && entry.ready)
                this._placeNew(entry);
        }

        // The windows left where they are have not settled either (see
        // followUntilSettled). Each is recorded once it has, so windows the
        // user never moves here still come back here.
        for (const entry of this._trackedEntries()) {
            if (isSettled(entry.win))
                this._followUntilSettled(entry);
        }
        this._state.lastSetupKey = setupKey;
        this._saveSoon();
    }

    _followUntilSettled(entry) {
        followUntilSettled(entry.win, {
            log: message => this._log.debug(message),
            onDone: () => {
                if (this._windows.get(entry.key) === entry)
                    this._recordSoon(entry);
            },
        });
    }

    /**
     * Raise the restored windows in the order they were stacked just
     * before the monitor layout changed, bottom first, so overlapping
     * windows end up in the same order. Raising does not move the focus.
     */
    _restoreStacking(restored) {
        const order = this._stacking;
        this._stacking = null;
        if (!order)
            return;
        const raised = [];
        for (const key of order) {
            const entry = this._windows.get(key);
            if (entry && restored.has(key)) {
                entry.win.raise();
                raised.push(key);
            }
        }
        this._log.debug(`restored the stacking order of ${raised.length} window(s)`);
    }

    /** What planRestore and planPins need to know of followed windows. */
    _planWindows(entries, setupKey) {
        return entries.map(entry => {
            const mem = this._memoryOf(entry);
            return {
                key: entry.key,
                wmClass: entry.win.get_wm_class(),
                title: entry.win.get_title(),
                spot: mem.spots[setupKey] ?? null,
                heldPinId: mem.pins[setupKey] ?? null,
            };
        });
    }

    /**
     * Put a window on the spot a plan gave it (a restore, or putting
     * windows on their pins). It is checked also when it is there already:
     * clients and other extensions may still move it. With a pin, the
     * window holds that pin in this setup from now on.
     *
     * @returns {'moved'|'already-there'|'no-monitor'|'not-movable'}
     */
    _placePlanned(entry, spot, pin, why) {
        if (pin)
            this._memoryOf(entry).pins[this._layout.key] = pin.id;
        const result = this._apply(entry, spot, {checkAlreadyThere: true});
        this._log.debug(`${result}: ${describeWindow(entry.win)} -> ` +
            `${describeSpot(spot, this._layout)} (${why})`);
        return result;
    }

    /** Log the exact-title pins skipped for the windows a plan left out. */
    _logExactTitleSkipsOf(entries, planned, taken) {
        for (const entry of entries) {
            if (!planned.has(entry.key))
                this._logExactTitleSkips(entry.win, taken);
        }
    }

    _logExactTitleSkips(win, taken) {
        const window = {wmClass: win.get_wm_class(), title: win.get_title()};
        for (const pin of exactTitlePinsSkipped(window, this._pinsFor(this._layout.key), taken)) {
            this._log.debug(`${describeWindow(win)}: skipped pin "${pin.title}", ` +
                'it only takes windows with exactly its title');
        }
    }

    _registerSetup(layout) {
        let setup = this._state.setups[layout.key];
        const monitors = layout.physical.map(p => ({id: p.id, label: p.label, builtin: p.builtin}));
        if (!setup) {
            const taken = Object.values(this._state.setups).map(s => s.name);
            setup = {
                name: defaultSetupName(layout.physical, taken),
                named: false,
                monitors,
                lastSeen: Date.now(),
            };
            this._state.setups[layout.key] = setup;
            this._log.debug(`new setup "${setup.name}" [${layout.key}]`);
        } else {
            setup.monitors = monitors;
            setup.lastSeen = Date.now();
        }
        return setup;
    }

    // --- New windows ------------------------------------------------------------

    _onTitleSettled(entry) {
        if (this._settler.settling) {
            entry.ready = true;
            return;
        }
        this._placeNew(entry);
    }

    _placeNew(entry) {
        entry.ready = false;
        const win = entry.win;
        if (!isTrackable(win)) {
            // Turned out to be a dialog or a skip-taskbar window.
            this._untrack(entry);
            delete this._state.openWindows[entry.key];
            return;
        }
        entry.phase = 'tracked';
        entry.waiter = null;

        if (entry.grabbed) {
            this._log.debug(`new ${describeWindow(win)}: left alone, the user moved or resized it first`);
            this._recordSoon(entry);
            this._saveSoon();
            return;
        }

        const setupKey = this._layout.key;
        const wmClass = win.get_wm_class();
        const held = heldPinIds(this._state, setupKey, this._liveKeys(), entry.key);
        const decision = decideNewWindow({
            window: {key: entry.key, wmClass, title: win.get_title()},
            pins: this._pinsFor(setupKey),
            held,
            remember: Boolean(wmClass && this._state.remember[wmClass]),
            closed: (wmClass && this._state.closed[wmClass]) || [],
            setupKey,
        });
        if (decision?.kind !== 'pin')
            this._logExactTitleSkips(win, held);
        if (decision?.kind === 'pin') {
            this._memoryOf(entry).pins[setupKey] = decision.pin.id;
            const result = this._apply(entry, decision.pin);
            const how = decision.pin.title === win.get_title()
                ? 'same title' : 'free pin of the app with the most similar title';
            this._log.debug(`new ${describeWindow(win)}: ${result} -> ` +
                `${describeSpot(decision.pin, this._layout)} (pin "${decision.pin.title}", ${how})`);
        } else if (decision?.kind === 'closed') {
            const result = this._apply(entry, decision.entry);
            this._log.debug(`new ${describeWindow(win)}: ${result} -> ` +
                `${describeSpot(decision.entry, this._layout)} ` +
                `(closed window "${decision.entry.title}")`);
        } else {
            this._log.debug(`new ${describeWindow(win)}: no pin or remembered spot, left where it opened`);
        }
        this._recordSoon(entry);
        this._saveSoon();
    }

    _onUnmanaging(entry) {
        const win = entry.win;
        if (entry.recordTimer.active) {
            entry.recordTimer.cancel();
            this._record(entry);
        }
        const mem = this._state.openWindows[entry.key];
        const wmClass = mem?.wmClass ?? win.get_wm_class();
        let urgent = false;
        if (mem && wmClass && this._state.remember[wmClass] && Object.keys(mem.spots).length) {
            addClosedEntries(this._state, wmClass, win.get_title() ?? mem.title, mem.spots, Date.now());
            this._log.debug(`closed ${describeWindow(win)}: remembered its spots in ` +
                `${Object.keys(mem.spots).length} setup(s)`);
            // Closing often comes right before logout; write at once.
            urgent = true;
        }
        this._untrack(entry);
        delete this._state.openWindows[entry.key];
        if (urgent)
            this._saveNow();
        else
            this._saveSoon();
    }

    // --- Saving -----------------------------------------------------------------

    _saveSoon() {
        this._saveTimer.poke();
    }

    _saveNow() {
        this._saveTimer.cancel();
        pruneState(this._state, {now: Date.now(), liveKeys: this._liveKeys()});
        this._store.save(this._state);
    }

    // --- For the menu and the shortcut ------------------------------------

    _pinsFor(setupKey) {
        return this._state.pins.filter(p => p.setupKey === setupKey);
    }

    /** @returns {{key: string, name: string}} */
    get currentSetup() {
        const key = this._layout.key;
        return {key, name: this._state.setups[key]?.name ?? key};
    }

    /** @returns {boolean} the monitor layout is changing right now */
    get settling() {
        return this._settler.settling;
    }

    /** Pins of a setup, oldest first. */
    pinsFor(setupKey) {
        return this._pinsFor(setupKey);
    }

    /** Other known setups that have pins: [{key, name, pins}]. */
    otherSetupsWithPins() {
        const current = this._layout.key;
        return Object.entries(this._state.setups)
            .filter(([key]) => key !== current)
            .map(([key, s]) => ({key, name: s.name, pins: this._pinsFor(key)}))
            .filter(s => s.pins.length > 0);
    }

    /** The window "pin this window" acts on: the focused app window. */
    focusedWindow() {
        const focus = global.display.focus_window;
        if (focus && isTrackable(focus))
            return focus;
        return this._windows.get(this._lastFocusedKey)?.win ?? null;
    }

    /**
     * Pin a window where it is now, in the current setup. A window that
     * already holds a pin in this setup moves that pin instead of getting
     * a second one. Another pin may be at the same place: two windows can
     * share a place on purpose, so it is pinned anyway, and the other pins
     * there are returned.
     *
     * @returns {{pin: object, moved: boolean, samePlace: object[]}|null}
     *   the pin, whether an existing pin was moved, and the other pins of
     *   this setup at the same place (see pinsSharingPlace); null when the
     *   window cannot be pinned
     */
    pinWindow(win) {
        if (!win || this._settler.settling || !isTrackable(win))
            return null;
        const wmClass = win.get_wm_class();
        if (!wmClass)
            return null;
        const entry = this._track(win, 'tracked');
        // Pinned where it is now: the check of a placement would move it away.
        dropFollow(win);
        // Pinned before it was placed: it stays where the user has it.
        this._stopWaiting(entry);
        const setupKey = this._layout.key;
        const mem = this._memoryOf(entry);
        const spot = readSpot(win, this._layout, mem.spots[setupKey] ?? null);
        if (!spot)
            return null;

        const now = Date.now();
        const fields = {wmClass, appName: appNameOf(win), title: win.get_title() ?? '', ...spot};
        let pin = this._state.pins.find(p => p.id === mem.pins[setupKey]);
        const moved = Boolean(pin);
        if (pin) {
            Object.assign(pin, fields);
        } else {
            let id = newPinId(now);
            while (this._state.pins.some(p => p.id === id))
                id = newPinId(now);
            pin = {id, ...fields, setupKey, created: now, exactTitle: false};
            this._state.pins.push(pin);
            mem.pins[setupKey] = pin.id;
        }
        mem.spots[setupKey] = {...spot, at: now};
        const workAreas = Object.fromEntries(this._layout.monitors.map(m => [m.id, m.workArea]));
        const samePlace = pinsSharingPlace(pin, this._pinsFor(setupKey), workAreas, pin.id);
        const others = samePlace.map(p => `${p.wmClass} "${p.title}"`).join(', ');
        this._log.debug(`${moved ? 'moved the pin of' : 'pinned'} ${describeWindow(win)} at ` +
            `${describeSpot(spot, this._layout)} in setup "${this.currentSetup.name}"` +
            `${others ? `, same place as the pins of ${others}` : ''}`);
        this._saveNow();
        return {pin, moved, samePlace};
    }

    /**
     * End the wait of a new window for its title to settle: the user acts
     * on it before it was placed, which replaces its placement as a new
     * window. A followed window that is not new is left as it is.
     */
    _stopWaiting(entry) {
        if (entry.phase !== 'waiting')
            return;
        entry.waiter.cancel();
        if (entry.shownId)
            entry.win.disconnect(entry.shownId);
        entry.shownId = 0;
        entry.waiter = null;
        entry.ready = false;
        entry.phase = 'tracked';
    }

    /**
     * Put the followed windows that have a pin in the current setup on
     * it; the others are left alone. Which pin: see planPins. Each window
     * is checked once it has settled, also when it is on its pin already,
     * and its spot is recorded once it is found there (see _apply).
     *
     * Nothing happens while the monitor layout is changing: the restore
     * after it places the windows for the new layout.
     *
     * @returns {number} how many windows were put on their pin
     */
    putWindowsOnPins() {
        return this._putOnPins(this._trackedEntries()).length;
    }

    /**
     * Put one window on its pin in the current setup, like
     * putWindowsOnPins. A new window whose title has not settled yet is
     * put on its pin now, and not placed again as a new window.
     *
     * @returns {{pin: object, monitor: number}|null} the pin and the index
     *   of its monitor; null when the window has no pin here, cannot be
     *   put on it, or the monitor layout is changing
     */
    putWindowOnPin(win) {
        if (!win || this._settler.settling || !isTrackable(win))
            return null;
        const [put] = this._putOnPins([this._track(win, 'tracked')]);
        if (!put)
            return null;
        return {pin: put.pin, monitor: this._layout.monitors.find(m => m.id === put.pin.monitor).index};
    }

    /**
     * @param {Entry[]} entries oldest first
     * @returns {Array<{entry: Entry, pin: object}>} the windows put on
     *   their pin (moved there, or found there)
     */
    _putOnPins(entries) {
        if (this._settler.settling)
            return [];
        const setupKey = this._layout.key;
        const planned = new Set(entries.map(entry => entry.key));
        const others = new Set([...this._windows.keys()].filter(key => !planned.has(key)));
        const held = heldPinIds(this._state, setupKey, others);
        const plan = planPins(this._planWindows(entries, setupKey), this._pinsFor(setupKey), held);
        const put = [];
        for (const {key, pin} of plan) {
            const entry = this._windows.get(key);
            this._stopWaiting(entry);
            const result = this._placePlanned(entry, pin, pin, 'its pin, on request');
            if (result === 'moved' || result === 'already-there')
                put.push({entry, pin});
        }
        const taken = new Set([...held, ...plan.map(item => item.pin.id)]);
        this._logExactTitleSkipsOf(entries, new Set(plan.map(item => item.key)), taken);
        this._log.debug(`put ${put.length} of ${entries.length} window(s) on their pins on request`);
        this._saveSoon();
        return put;
    }

    removePin(id) {
        const pin = this._state.pins.find(p => p.id === id);
        if (!pin)
            return;
        this._state.pins = this._state.pins.filter(p => p.id !== id);
        this._log.debug(`removed pin ${pin.wmClass} "${pin.title}"`);
        this._saveNow();
    }

    /** Whether a pin only takes windows with exactly its title. */
    setPinExactTitle(id, on) {
        const pin = this._state.pins.find(p => p.id === id);
        if (!pin || pin.exactTitle === on)
            return;
        pin.exactTitle = on;
        this._log.debug(`pin ${pin.wmClass} "${pin.title}": only this exact title ${on ? 'on' : 'off'}`);
        this._saveNow();
    }

    /** Rename a setup; an empty name gives it back its default name. */
    renameSetup(setupKey, name) {
        const setup = this._state.setups[setupKey];
        if (!setup)
            return;
        const trimmed = name.trim();
        if (trimmed) {
            setup.name = trimmed;
            setup.named = true;
        } else {
            const taken = Object.entries(this._state.setups)
                .filter(([key]) => key !== setupKey).map(([, s]) => s.name);
            setup.name = defaultSetupName(setup.monitors, taken);
            setup.named = false;
        }
        this._saveNow();
    }

    /**
     * Apps for the "remember closed windows" switches: apps with open
     * windows and apps already switched on, by name.
     *
     * @returns {Array<{wmClass: string, appName: string, on: boolean}>}
     */
    rememberChoices() {
        const apps = new Map();
        for (const [wmClass, r] of Object.entries(this._state.remember))
            apps.set(wmClass, {wmClass, appName: r.appName, on: true});
        for (const entry of this._windows.values()) {
            const wmClass = entry.win.get_wm_class();
            if (wmClass && !apps.has(wmClass))
                apps.set(wmClass, {wmClass, appName: appNameOf(entry.win), on: false});
        }
        return [...apps.values()].sort((a, b) => a.appName.localeCompare(b.appName));
    }

    setRemember(wmClass, appName, on) {
        if (on) {
            this._state.remember[wmClass] = {appName};
        } else {
            delete this._state.remember[wmClass];
            delete this._state.closed[wmClass];
        }
        this._log.debug(`remember closed windows of ${wmClass}: ${on ? 'on' : 'off'}`);
        this._saveNow();
    }
}
