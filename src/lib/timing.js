// Timers that wait for things to settle. No Shell imports: the timer
// functions are passed in, so tests can drive a fake clock.
//
// timers = {add(ms, fn) -> handle, remove(handle)}

import {landedAt, sameRect} from './geometry.js';

/** Milliseconds after the last monitors-changed before the layout counts
 * as settled. Docks bring monitors up one after another over a second or
 * two, and a resume can drop and re-add them. */
export const MONITORS_SETTLE_MS = 1500;

/** A new window's title must stay unchanged this long before it is
 * matched (Chrome and Electron apps change it right after mapping). */
export const TITLE_QUIET_MS = 1000;

/** ...but a new window is matched at the latest this long after it was
 * shown, even if its title keeps changing. */
export const TITLE_MAX_WAIT_MS = 3000;

/** Window moves are recorded this long after the last change, so a drag
 * records once at the end. */
export const RECORD_DEBOUNCE_MS = 500;

/** State is written to disk this long after the last change. */
export const SAVE_DEBOUNCE_MS = 2000;

/** A window that was placed is checked once its frame has not changed for
 * this long while it is on the workspace that is shown (and, after a
 * monitor change, one that was not placed has settled then). A client
 * that moves or resizes the window again on its own does so right after
 * it has drawn it at its new place (or right after its workspace is
 * shown). */
export const PLACED_QUIET_MS = 1000;

/** ...but at the latest this long after the wait started counting, even if
 * the frame keeps changing. The wait only starts counting once the window
 * is on the workspace that is shown and its app has answered the first
 * move (see PlacementCheck). */
export const LAND_TIMEOUT_MS = 2000;

/** How often a window is placed on its spot at most: the placement, and
 * one more when the check finds it elsewhere. */
export const PLACE_ATTEMPTS = 2;

/**
 * Whether where a window is may be saved as its spot now: not while the
 * monitor layout changes (Mutter moves windows off monitors that go away),
 * and not before the window has settled (see PlacementCheck): after it was
 * placed, until it was found on its spot or the check gave up; after a
 * monitor change, until it has been quiet on the shown workspace. The
 * snapshot before a monitor change, a window that closes and a move all
 * go by this.
 *
 * @param {object} args
 * @param {boolean} args.tracked the window was placed as a new window (or
 *   was there when the extension started)
 * @param {boolean} args.layoutChanging the monitor layout is changing
 * @param {boolean} args.settled see PlacementCheck
 * @returns {boolean}
 */
export function maySave({tracked, layoutChanging, settled}) {
    return tracked && !layoutChanging && settled;
}

/**
 * Calls onDone once nothing has poked it for `quiet` ms, or `max` ms after
 * start, whichever comes first. Without `max`, it waits for quiet only.
 */
export class QuietTimer {
    /**
     * @param {{add: Function, remove: Function}} timers
     * @param {{quiet: number, max?: number, onDone: Function}} options
     */
    constructor(timers, {quiet, max = 0, onDone}) {
        this._timers = timers;
        this._quiet = quiet;
        this._max = max;
        this._onDone = onDone;
        this._quietHandle = null;
        this._maxHandle = null;
        this.active = false;
    }

    /** Start waiting, or restart the quiet period if already waiting. */
    poke() {
        if (!this.active) {
            this.active = true;
            if (this._max > 0)
                this._maxHandle = this._timers.add(this._max, () => this._finish());
        }
        if (this._quietHandle !== null)
            this._timers.remove(this._quietHandle);
        this._quietHandle = this._timers.add(this._quiet, () => this._finish());
    }

    _finish() {
        this._clear();
        this.active = false;
        this._onDone();
    }

    _clear() {
        if (this._quietHandle !== null)
            this._timers.remove(this._quietHandle);
        if (this._maxHandle !== null)
            this._timers.remove(this._maxHandle);
        this._quietHandle = null;
        this._maxHandle = null;
    }

    /** Stop waiting without calling onDone. */
    cancel() {
        this._clear();
        this.active = false;
    }
}

/**
 * Tracks the monitor layout changing. While it changes, nothing may be
 * recorded; when it has been quiet for MONITORS_SETTLE_MS, onSettled runs.
 */
export class MonitorSettler {
    /**
     * @param {{add: Function, remove: Function}} timers
     * @param {{onStart: Function, onSettled: Function, delay?: number}} options
     */
    constructor(timers, {onStart, onSettled, delay = MONITORS_SETTLE_MS}) {
        this._onStart = onStart;
        this._timer = new QuietTimer(timers, {quiet: delay, onDone: () => onSettled()});
    }

    /** @returns {boolean} the layout is changing */
    get settling() {
        return this._timer.active;
    }

    /** The layout changed (again). */
    poke() {
        const starting = !this._timer.active;
        this._timer.poke();
        if (starting)
            this._onStart();
    }

    cancel() {
        this._timer.cancel();
    }
}

/**
 * Checks that a window window-pins placed stays on its spot, and places it
 * again once when it does not. After a monitor change this also covers a
 * window that was already on its spot: that counts as its placement.
 *
 * A Wayland app moves and resizes its window only when it draws it again:
 * often within a frame, but at times many seconds later, and a window on
 * a workspace that is not shown often only once that workspace is shown.
 * Until the frame has changed after the first move was asked for, or is on
 * its spot already, the request is pending: the check does not count down,
 * does not place the window again and does not give up, without a time
 * limit. A window whose app never draws it again stays pending until the
 * check is cancelled (the user grabs it, the monitors change, it closes);
 * it is not saved meanwhile, and the memory keeps the spot it was sent to.
 * Only that first move is pending: once the app has answered it (or the
 * window was found on its spot), the app responds, and placing the window
 * again may leave its frame as it is (GNOME keeps it where it is, or the
 * app refuses the size), so no answer would ever come.
 *
 * A window to be maximized in one direction is maximized once its frame
 * has arrived at the target (landedAt): maximizing in one direction keeps
 * the frame's other direction, so a half-tiled window comes back on its
 * half. Maximizing it before the move has landed would keep its old x and
 * width.
 *
 * Once the request is answered, the check waits until the window is on
 * the workspace that is shown and its frame has been quiet for
 * PLACED_QUIET_MS (at most LAND_TIMEOUT_MS once that wait has started; it
 * then runs to the end, even if the window is hidden again), since some
 * apps move or resize their window again on their own right after it is
 * placed (or, after a monitor change, once its workspace is shown). When
 * the window is not on its spot then, placeAgain() puts it there again and
 * the quiet wait starts over; when it misses again, the check gives up.
 *
 * A window that was not placed (`placed` null) is only waited for: it has
 * settled, and is confirmed, once it has been quiet on the shown
 * workspace the same way. After a monitor change this is when where it is
 * counts (see maySave).
 *
 * @typedef {{x: number, y: number, width: number, height: number}} Rect
 * @typedef {object} Placed what putting a window on its spot did
 * @property {'moved'|'already-there'|'no-monitor'|'not-movable'} result
 * @property {Rect} [target] the spot's frame in stage coordinates
 * @property {number} [maximizeLater] maximize flags to set once the frame
 *   has arrived at the target
 *
 * Callbacks:
 * - frame(): the window's frame in stage coordinates
 * - isVisible(): the window is on the shown workspace (or on all)
 * - isAtSpot(): the window is on its spot
 * - placeAgain(): place it again; returns a Placed
 * - maximize(flags): set these maximize flags
 * - onDeferred(): the wait is held back for a hidden workspace (once per
 *   attempt)
 * - onDone(outcome): 'confirmed' (on its spot), 'missed' (not on its spot
 *   after the last attempt, or it could not be placed again)
 */
export class PlacementCheck {
    /**
     * @param {{add: Function, remove: Function}} timers
     * @param {Placed|null} placed how the window was put on its spot:
     *   'moved' or 'already-there'; null for a window that was not placed,
     *   which settles once it has been quiet on the shown workspace
     * @param {object} callbacks
     */
    constructor(timers, placed, {
        frame, isVisible, isAtSpot, placeAgain, maximize, onDeferred = () => {}, onDone,
    }) {
        this._frame = frame;
        this._isVisible = isVisible;
        this._isAtSpot = isAtSpot;
        this._placeAgain = placeAgain;
        this._maximize = maximize;
        this._onDeferred = onDeferred;
        this._onDone = onDone;
        this._timer = new QuietTimer(timers, {
            quiet: PLACED_QUIET_MS,
            max: LAND_TIMEOUT_MS,
            onDone: () => this._check(),
        });
        this.attempt = 1;
        this.active = true;
        /** placeAgain() is running: changes it causes belong to the attempt
         * before, not to the one it starts. */
        this._placing = false;
        this._begin(placed);
        this._requestFrame = placed?.result === 'moved' ? this._frame() : null;
        /** The first move was asked for and the app has not answered it yet. */
        this.pending = this._requestFrame !== null;
    }

    /** The spot's frame the window was last sent to; null when it was
     * not placed. */
    get target() {
        return this._target;
    }

    /** Start an attempt: the window was just placed. */
    _begin(placed) {
        this._placed = placed !== null;
        this._target = placed?.target ?? null;
        this._maximizeLater = placed?.maximizeLater ?? 0;
        this.deferred = false;
    }

    /** The window was placed, its frame, maximize state or workspace
     * changed, or another workspace is shown. */
    changed() {
        if (!this.active || this._placing)
            return;
        const frame = this._frame();
        const landed = this._target !== null && landedAt(frame, this._target);
        if (this._maximizeLater && landed) {
            const flags = this._maximizeLater;
            this._maximizeLater = 0;
            this._maximize(flags);
        }
        if (this.pending && (landed || !sameRect(frame, this._requestFrame, 0) || this._isAtSpot()))
            this.pending = false;

        if (this._timer.active) {
            this._timer.poke();
        } else if (!this._isVisible()) {
            if (!this.deferred) {
                this.deferred = true;
                this._onDeferred();
            }
        } else if (!this.pending) {
            this._timer.poke();
        }
    }

    _check() {
        if (!this._placed || this._isAtSpot()) {
            this._finish('confirmed');
            return;
        }
        if (this.attempt >= PLACE_ATTEMPTS) {
            this._finish('missed');
            return;
        }
        this.attempt++;
        // Flags left from the first try would be set for its target.
        this._maximizeLater = 0;
        let again;
        this._placing = true;
        try {
            again = this._placeAgain();
        } finally {
            this._placing = false;
        }
        if (again.result === 'already-there') {
            this._finish('confirmed');
        } else if (again.result !== 'moved') {
            this._finish('missed');
        } else {
            this._begin(again);
            this.changed();
        }
    }

    _finish(outcome) {
        this._timer.cancel();
        this.active = false;
        this._onDone(outcome);
    }

    /** Stop checking without calling onDone. */
    cancel() {
        this._timer.cancel();
        this.active = false;
    }
}
