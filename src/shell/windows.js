// Reading a window's spot and putting a window on a spot.

import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import {isAppWindow} from '../lib/filter.js';
import {atSpot, fitsMaximized, toAbsolute, toRelative, sameRect} from '../lib/geometry.js';
import {PlacementCheck} from '../lib/timing.js';
import {timers} from './timers.js';

const BOTH = Meta.MaximizeFlags.BOTH;

/** Key of a live window: Mutter's stable sequence, unique per shell run. */
export function windowKey(win) {
    return String(win.get_stable_sequence());
}

/** Whether the window is an app window that may be placed. */
export function isTrackable(win) {
    return isAppWindow({
        normalType: win.get_window_type() === Meta.WindowType.NORMAL,
        overrideRedirect: win.is_override_redirect(),
        skipTaskbar: win.is_skip_taskbar(),
        transient: win.get_transient_for() !== null,
        wmClass: win.get_wm_class(),
        gtkAppId: win.get_gtk_application_id(),
        title: win.get_title(),
    });
}

/** Display name of the window's app, or its wm_class. */
export function appNameOf(win) {
    const app = Shell.WindowTracker.get_default().get_window_app(win);
    return app?.get_name() ?? win.get_wm_class() ?? '';
}

function workspaceOf(win) {
    if (win.is_on_all_workspaces())
        return -1;
    return win.get_workspace()?.index() ?? -1;
}

/**
 * The window's current spot on a layout, or null when it is not on a
 * monitor of that layout.
 *
 * A fully maximized or fullscreen window's frame is the whole work area
 * or monitor; then the rect of `previous` (its last spot in this setup) is
 * kept if it was on the same monitor, so restoring and later unmaximizing
 * gives back its normal size.
 *
 * A window maximized in one direction only (GNOME's half tiling is
 * vertical maximize at half the width) keeps its actual frame: that frame
 * is where it has to come back to.
 *
 * A maximized window whose frame does not fill its work area in the
 * directions it is maximized in has no spot (null): Mutter already
 * reports it maximized on its monitor, but the frame is still the one its
 * app drew before a monitor change (see fitsMaximized).
 *
 * @param {Meta.Window} win
 * @param {import('./monitors.js').Layout} layout
 * @param {object|null} previous
 * @returns {object|null}
 */
export function readSpot(win, layout, previous = null) {
    const monitor = layout.monitors.find(m => m.index === win.get_monitor());
    if (!monitor)
        return null;
    const maximized = win.get_maximize_flags();
    const fullscreen = win.is_fullscreen();
    const frame = win.get_frame_rect();
    if (!fullscreen && !fitsMaximized(frame, maximized, monitor.workArea))
        return null;
    let rect = toRelative(frame, monitor.workArea);
    if ((maximized === BOTH || fullscreen) && previous?.monitor === monitor.id)
        rect = {...previous.rect};
    return {
        monitor: monitor.id,
        workspace: workspaceOf(win),
        rect,
        maximized,
        fullscreen,
    };
}

/**
 * Whether the window is already on the spot. Fully maximized and
 * fullscreen windows only need the right monitor; others, including
 * windows maximized in one direction, the same frame.
 */
function isAt(win, spot, monitor, target) {
    if (win.get_monitor() !== monitor.index)
        return false;
    if (spot.workspace >= 0 && !win.is_on_all_workspaces() &&
        workspaceOf(win) !== spot.workspace)
        return false;
    if (win.is_fullscreen() !== spot.fullscreen ||
        win.get_maximize_flags() !== spot.maximized)
        return false;
    if (spot.fullscreen || spot.maximized === BOTH)
        return true;
    return sameRect(win.get_frame_rect(), target);
}

/** Whether the window is on the workspace that is shown, or on all. */
function onActiveWorkspace(win) {
    return win.located_on_workspace(global.workspace_manager.get_active_workspace());
}

function describe(win) {
    return `${win.get_wm_class()} "${win.get_title()}"`;
}

function describeRect(r) {
    return `${r.width}x${r.height}+${r.x}+${r.y}`;
}

function frameOf(win) {
    const r = win.get_frame_rect();
    return {x: r.x, y: r.y, width: r.width, height: r.height};
}

/**
 * Whether the window is on its spot, as the placement check sees it: the
 * spot's monitor and maximize state, and the frame within landedAt's
 * tolerance (not the workspace: the check runs once the window is on the
 * shown workspace).
 */
function isOnSpot(win, spot, layout) {
    const monitor = layout.monitors.find(m => m.id === spot.monitor);
    if (!monitor)
        return false;
    return atSpot({
        monitor: win.get_monitor(),
        frame: win.get_frame_rect(),
        maximized: win.get_maximize_flags(),
        fullscreen: win.is_fullscreen(),
    }, {
        monitor: monitor.index,
        target: toAbsolute(spot.rect, monitor.workArea),
        maximized: spot.maximized,
        fullscreen: spot.fullscreen,
    });
}

/**
 * Put the window on the spot. A window to be maximized in one direction is
 * maximized by its PlacementCheck once its frame has arrived at the
 * target.
 *
 * @returns {import('../lib/timing.js').Placed}
 */
function putOnSpot(win, spot, layout) {
    const monitor = layout.monitors.find(m => m.id === spot.monitor);
    if (!monitor)
        return {result: 'no-monitor'};
    const target = toAbsolute(spot.rect, monitor.workArea);
    if (isAt(win, spot, monitor, target))
        return {result: 'already-there', target, maximizeLater: 0};
    if (!win.allows_move())
        return {result: 'not-movable'};

    let maximizeLater = 0;
    if (spot.fullscreen && win.is_fullscreen()) {
        if (win.get_monitor() !== monitor.index)
            win.move_to_monitor(monitor.index);
    } else if (!spot.fullscreen && spot.maximized === BOTH && win.get_maximize_flags() === BOTH &&
               !win.is_fullscreen()) {
        // Mutter moves a maximized window to another monitor and keeps it
        // maximized there, with its normal size carried along.
        if (win.get_monitor() !== monitor.index)
            win.move_to_monitor(monitor.index);
    } else {
        if (win.is_fullscreen())
            win.unmake_fullscreen();
        if (win.get_maximize_flags())
            win.unmaximize();
        win.move_resize_frame(false, target.x, target.y, target.width, target.height);
        if (spot.maximized === BOTH)
            win.maximize();
        else
            maximizeLater = spot.maximized;
        if (spot.fullscreen)
            win.make_fullscreen();
    }

    // After the move: with "workspaces on primary display only", windows on
    // other monitors are on all workspaces and have none to change.
    if (spot.workspace >= 0 && !win.is_on_all_workspaces()) {
        const count = global.workspace_manager.get_n_workspaces();
        const index = Math.min(spot.workspace, count - 1);
        if (workspaceOf(win) !== index)
            win.change_workspace_by_index(index, false);
    }
    return {result: 'moved', target, maximizeLater};
}

/** Windows that have not settled, by window, each with its follow. */
const follows = new Map();

/**
 * Follow a window until it has settled (see PlacementCheck): one that was
 * just put on its spot (moved there, or found already there) until the
 * check has found it on its spot, or given up; one that was not placed
 * (`spot` null), after a monitor change, until it has been quiet on the
 * shown workspace. The check also maximizes a window that is to be
 * maximized in one direction once it has arrived. Mutter has no public
 * call for its edge-tile mode, so a half-tiled window ends up maximized
 * vertically at half width rather than edge-tiled; it looks the same, and
 * Super+Left/Right tile it again.
 *
 * The follow is dropped, and the window counts as settled, when the user
 * grabs or pins the window, it is placed again or no longer followed, the
 * monitors change, or the extension is disabled.
 */
function follow(win, {spot, layout, placed, log, onDone}) {
    const followed = {ids: [], managerId: 0};
    const manager = global.workspace_manager;
    const stop = () => {
        if (follows.get(win) === followed)
            follows.delete(win);
        for (const id of followed.ids)
            win.disconnect(id);
        followed.ids = [];
        if (followed.managerId)
            manager.disconnect(followed.managerId);
        followed.managerId = 0;
    };
    const check = new PlacementCheck(timers, placed, {
        frame: () => frameOf(win),
        isVisible: () => onActiveWorkspace(win),
        isAtSpot: () => isOnSpot(win, spot, layout),
        placeAgain: () => {
            log?.(`${describe(win)} moved off its spot (at ${describeRect(frameOf(win))}, ` +
                `maximized ${win.get_maximize_flags()}; its spot is at ${describeRect(check.target)}); ` +
                'placing it again');
            return putOnSpot(win, spot, layout);
        },
        maximize: flags => win.set_maximize_flags(flags),
        onDeferred: () => log?.(spot
            ? `${describe(win)} is on a hidden workspace; will check it is on its spot once that workspace is shown`
            : `${describe(win)} is on a hidden workspace; where it is counts once that workspace is shown`),
        onDone: outcome => {
            stop();
            if (outcome === 'missed') {
                log?.(`${describe(win)} did not stay on its spot at ${describeRect(check.target)}; ` +
                    `left where it is (at ${describeRect(frameOf(win))})`);
            } else if (check.attempt > 1) {
                log?.(`${describe(win)} is on its spot after placing it again`);
            }
            onDone?.(outcome);
        },
    });
    followed.cancel = () => {
        if (check.pending) {
            log?.(`${describe(win)} never moved to its spot at ${describeRect(check.target)} ` +
                `(still at ${describeRect(frameOf(win))}); no longer followed`);
        }
        check.cancel();
        stop();
    };
    const changed = () => check.changed();
    followed.ids = [
        win.connect('position-changed', changed),
        win.connect('size-changed', changed),
        // Whether the window is shown changes when it moves to another
        // workspace, or another workspace is shown (below).
        win.connect('workspace-changed', changed),
    ];
    followed.managerId = manager.connect('active-workspace-changed', changed);
    follows.set(win, followed);
    changed();
}

/**
 * Whether the window has settled: it is not followed after a placement or
 * a monitor change (see follow). Where a window that has not settled is
 * must not be taken as its spot.
 */
export function isSettled(win) {
    return !follows.has(win);
}

/**
 * Follow a window that was not placed after a monitor change until it has
 * been quiet on the shown workspace. Mutter moves windows off monitors
 * that went away, and a Wayland app draws its window at the new place
 * only later, on a hidden workspace often only once that is shown; until
 * then Mutter reports the frame from before.
 *
 * This still fails for a window on the shown workspace whose app does not
 * draw it again after Mutter moved it: Mutter has no public call to tell
 * that a move still waits for the app, so the window counts as settled
 * after a quiet second.
 *
 * @param {Meta.Window} win
 * @param {object} options
 * @param {Function|null} [options.log] debug log for what happens later
 * @param {Function|null} [options.onDone] called once it has settled (not
 *   when the follow is dropped)
 */
export function followUntilSettled(win, {log = null, onDone = null} = {}) {
    dropFollow(win);
    follow(win, {spot: null, layout: null, placed: null, log, onDone});
}

/** Drop the window's follow, if any: the user grabbed it, pinned it, or it
 * is no longer followed. */
export function dropFollow(win) {
    follows.get(win)?.cancel();
}

/** Drop all follows (the monitors change again, or the extension is
 * disabled). */
export function dropAllFollows() {
    for (const followed of [...follows.values()])
        followed.cancel();
}

/**
 * Put the window on a spot of the current layout. When it is moved, it is
 * checked once it is on the shown workspace and its frame has been quiet,
 * and placed again once if it is not on the spot (see PlacementCheck).
 *
 * With `checkAlreadyThere`, a window that is already on the spot is
 * followed and checked the same way. After a monitor change, clients and
 * other extensions still move windows that were on their spot: a client
 * whose window is on a hidden workspace often does so once that
 * workspace is shown, and tiling extensions restarted on resume do so
 * within the second. Without the check, those moves would be recorded as
 * the window's spot in this setup.
 *
 * Until the check ends, the window has not settled (isSettled).
 *
 * @param {Meta.Window} win
 * @param {object} spot
 * @param {import('./monitors.js').Layout} layout
 * @param {object} [options]
 * @param {boolean} [options.checkAlreadyThere] also check a window that
 *   is already on the spot
 * @param {Function|null} [options.log] debug log for what happens later
 * @param {Function|null} [options.onDone] called with 'confirmed' or
 *   'missed' when the check of a followed window ends (not when the
 *   placement is dropped)
 * @returns {'moved'|'already-there'|'no-monitor'|'not-movable'}
 */
export function applySpot(win, spot, layout, {checkAlreadyThere = false, log = null, onDone = null} = {}) {
    // A follow from before would check the window against its earlier
    // spot, or maximize it for that spot.
    dropFollow(win);
    const placed = putOnSpot(win, spot, layout);
    if (placed.result === 'moved' || (checkAlreadyThere && placed.result === 'already-there'))
        follow(win, {spot, layout, placed, log, onDone});
    return placed.result;
}

/**
 * Short human description of a spot, for the debug log: its rect in the
 * work area, and the frame that gives on the screen.
 */
export function describeSpot(spot, layout) {
    const monitor = layout.monitors.find(m => m.id === spot.monitor);
    const where = monitor ? `monitor ${monitor.index}` : 'missing monitor';
    const screen = monitor ? ` (${describeRect(toAbsolute(spot.rect, monitor.workArea))} on screen)` : '';
    const state = spot.fullscreen ? ' fullscreen'
        : spot.maximized === BOTH ? ' maximized'
            : spot.maximized ? ` maximized ${spot.maximized === Meta.MaximizeFlags.VERTICAL ? 'vertically' : 'horizontally'}`
                : '';
    return `${where} (${spot.monitor}), workspace ${spot.workspace}, ` +
        `${describeRect(spot.rect)}${screen}${state}`;
}
