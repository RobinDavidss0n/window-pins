// Deciding where windows go. No Shell imports: testable outside the shell.
//
// A spot is {monitor, workspace, rect, maximized, fullscreen}: monitor is a
// logical monitor id (see setup.js), workspace an index or -1 for "on all
// workspaces", rect relative to the monitor's work area (see geometry.js),
// maximized the Meta.MaximizeFlags bits (0 none, 1 horizontal, 2 vertical,
// 3 both).

import {sameRect, spotFrame} from './geometry.js';

function titleWords(title) {
    return (title ?? '').toLowerCase().split(/[\s\-–—|·:,;()[\]{}<>"']+/).filter(Boolean);
}

/**
 * How alike two titles are: the number of words of `title` that also
 * occur in `other` (each word of `other` counts once). Apps put fixed
 * parts in their titles, such as the vault or account and the app's name
 * ("NOTE - RD - work - Obsidian 1.15.1", "Gmail - Inbox (3) - name@work
 * - Work Mail"), around a part that changes (the note, the mail); the
 * fixed parts are what two titles of the same window share.
 *
 * @param {string|null} title
 * @param {string|null} other
 * @returns {number}
 */
export function titleSimilarity(title, other) {
    const counts = new Map();
    for (const word of titleWords(other))
        counts.set(word, (counts.get(word) ?? 0) + 1);
    let shared = 0;
    for (const word of titleWords(title)) {
        const n = counts.get(word) ?? 0;
        if (n > 0) {
            shared++;
            counts.set(word, n - 1);
        }
    }
    return shared;
}

/**
 * The item whose title is most like `title`; the first one on a tie.
 *
 * @param {Array<{title: string}>} items
 * @param {string|null} title
 * @returns {object|null}
 */
export function mostSimilar(items, title) {
    let best = null;
    let bestScore = -1;
    for (const item of items) {
        const score = titleSimilarity(title, item.title);
        if (score > bestScore) {
            best = item;
            bestScore = score;
        }
    }
    return best;
}

/**
 * Match windows to pins of one setup.
 *
 * A pin whose title equals the window's title wins. A window without such
 * a pin takes the pin of its app (by wm_class) that no window holds yet
 * and whose title is most like the window's (see titleSimilarity); on a
 * tie, the oldest. A pin with `exactTitle` set only takes a window with
 * its title. Each pin is held by at most one window.
 *
 * Exact titles are matched for all windows before any falls back, so an
 * earlier window cannot take the pin a later window matches by title.
 *
 * @param {Array<{key: string, wmClass: string|null, title: string|null}>} windows
 *   in the order they should get fallback pins (oldest first)
 * @param {Array<{id: string, wmClass: string, title: string}>} pins
 *   pins of the setup, in the order they were made
 * @param {Set<string>} held ids of pins other windows already hold
 * @returns {Map<string, object>} window key -> pin
 */
export function assignPins(windows, pins, held = new Set()) {
    const result = new Map();
    const taken = new Set(held);
    const take = (w, pin) => {
        result.set(w.key, pin);
        taken.add(pin.id);
    };

    for (const w of windows) {
        if (!w.wmClass)
            continue;
        const pin = pins.find(p => !taken.has(p.id) &&
            p.wmClass === w.wmClass && p.title === w.title);
        if (pin)
            take(w, pin);
    }
    for (const w of windows) {
        if (!w.wmClass || result.has(w.key))
            continue;
        const pin = mostSimilar(pins.filter(p => !taken.has(p.id) && !p.exactTitle &&
            p.wmClass === w.wmClass), w.title);
        if (pin)
            take(w, pin);
    }
    return result;
}

/**
 * Free pins of the window's app that would have been candidates for it
 * but only take windows with their exact title. For the debug log.
 *
 * @param {{wmClass: string|null, title: string|null}} window
 * @param {Array<object>} pins pins of the setup
 * @param {Set<string>} taken ids of pins held by windows
 * @returns {Array<object>}
 */
export function exactTitlePinsSkipped(window, pins, taken) {
    if (!window.wmClass)
        return [];
    return pins.filter(p => p.exactTitle && p.wmClass === window.wmClass &&
        p.title !== window.title && !taken.has(p.id));
}

/**
 * Whether two titles are alike enough to be the same window: they share at
 * least half the words of the shorter one. Apps such as Claude name each
 * window after its content ("Desktop feed readability", "Tibber vs own
 * battery control"); a filler word like "and" in common is not enough.
 *
 * @param {string|null} title
 * @param {string|null} other
 * @returns {boolean}
 */
export function titlesAlike(title, other) {
    const shorter = Math.min(titleWords(title).length, titleWords(other).length);
    const shared = titleSimilarity(title, other);
    return shared > 0 && shared * 2 >= shorter;
}

/**
 * Pick the remembered spot of a closed window for a new window of the
 * same app: the most recent one with the same title in this setup,
 * otherwise the one in this setup with the most similar title (see
 * titleSimilarity), the most recently closed on a tie. A closed window
 * whose title is not alike (see titlesAlike) is not used: the new window
 * is a different one.
 *
 * @param {Array<{title: string, setupKey: string, closedAt: number}>} entries
 *   closed-window entries of the app
 * @param {string|null} title
 * @param {string} setupKey
 * @returns {object|null}
 */
export function chooseClosedSpot(entries, title, setupKey) {
    const inSetup = entries
        .filter(e => e.setupKey === setupKey)
        .sort((a, b) => b.closedAt - a.closedAt);
    return inSetup.find(e => e.title === title) ??
        mostSimilar(inSetup.filter(e => titlesAlike(title, e.title)), title);
}

/**
 * Where a newly opened window goes, if anywhere.
 *
 * @param {object} args
 * @param {{key: string, wmClass: string|null, title: string|null}} args.window
 * @param {Array<object>} args.pins pins of the current setup
 * @param {Set<string>} args.held ids of pins held by other open windows
 * @param {boolean} args.remember the app has "remember closed windows" on
 * @param {Array<object>} args.closed closed-window entries of the app
 * @param {string} args.setupKey
 * @returns {{kind: 'pin', pin: object} | {kind: 'closed', entry: object} | null}
 */
export function decideNewWindow({window, pins, held, remember, closed, setupKey}) {
    const pin = assignPins([window], pins, held).get(window.key);
    if (pin)
        return {kind: 'pin', pin};
    if (remember && window.wmClass) {
        const entry = chooseClosedSpot(closed ?? [], window.title, setupKey);
        if (entry)
            return {kind: 'closed', entry};
    }
    return null;
}

/**
 * Which pin each window goes to. A window that holds a pin of this setup
 * keeps it; the others are matched to the pins nobody holds, as a new
 * window is (see assignPins). Held pins are claimed for all windows
 * before any is matched, so a match never takes a pin a later window
 * holds. Windows with neither are left out. No pin goes to two windows:
 * of two windows holding the same pin, the first keeps it.
 *
 * @param {Array<{key: string, wmClass: string|null, title: string|null,
 *   heldPinId: string|null}>} windows oldest first; heldPinId is the pin
 *   the window holds in this setup (an id of a removed pin counts as none)
 * @param {Array<object>} pins pins of the setup
 * @param {Set<string>} held ids of pins that windows not in `windows` hold
 * @returns {Array<{key: string, pin: object}>} in the order of `windows`
 */
export function planPins(windows, pins, held = new Set()) {
    const byId = new Map(pins.map(p => [p.id, p]));
    const taken = new Set(held);
    const result = new Map();
    const unmatched = [];

    for (const w of windows) {
        const heldPin = w.heldPinId ? byId.get(w.heldPinId) : null;
        if (heldPin && !taken.has(heldPin.id)) {
            taken.add(heldPin.id);
            result.set(w.key, heldPin);
        } else {
            unmatched.push(w);
        }
    }
    for (const [key, pin] of assignPins(unmatched, pins, taken))
        result.set(key, pin);
    return windows.filter(w => result.has(w.key)).map(w => ({key: w.key, pin: result.get(w.key)}));
}

/**
 * The pins that put their window in the same place as `spot`: on the same
 * monitor and workspace (a pin or spot on all workspaces shares any), and
 * taking up the same frame within sameRect's tolerance, as the window
 * gets it (see spotFrame: the whole work area when fully maximized, the
 * work area's height for a half-tiled window), or both fullscreen.
 * Windows that overlap, or sit on the two halves of a monitor, are not in
 * the same place.
 *
 * @param {object} spot
 * @param {Array<object>} pins pins of the setup
 * @param {{[monitorId: string]: {x: number, y: number, width: number, height: number}}} workAreas
 *   work areas of the setup's monitors
 * @param {string|null} exceptId a pin to leave out (the window's own)
 * @returns {Array<object>} in the order of `pins`
 */
export function pinsSharingPlace(spot, pins, workAreas, exceptId = null) {
    const area = workAreas[spot.monitor];
    if (!area)
        return [];
    const frame = spotFrame(spot, area);
    return pins.filter(p => p.id !== exceptId &&
        p.monitor === spot.monitor &&
        (p.workspace < 0 || spot.workspace < 0 || p.workspace === spot.workspace) &&
        p.fullscreen === spot.fullscreen &&
        (spot.fullscreen || sameRect(spotFrame(p, area), frame)));
}

/**
 * Where open windows go after switching to a setup.
 *
 * A window that has been in this setup before goes back to where it was
 * last, and keeps the pin it holds there for itself. The other windows go
 * to their pin (see planPins). Windows with neither are left where they
 * are.
 *
 * @param {Array<{key: string, wmClass: string|null, title: string|null,
 *   spot: object|null, heldPinId: string|null}>} windows oldest first;
 *   spot is the remembered spot for this setup, heldPinId the pin the
 *   window holds in this setup
 * @param {Array<object>} pins pins of the setup
 * @returns {Array<{key: string, kind: 'remembered'|'pin', spot: object,
 *   pin?: object}>}
 */
export function planRestore(windows, pins) {
    const remembered = windows.filter(w => w.spot);
    const held = new Set(remembered.map(w => w.heldPinId).filter(Boolean));
    return [
        ...remembered.map(w => ({key: w.key, kind: 'remembered', spot: w.spot})),
        ...planPins(windows.filter(w => !w.spot), pins, held)
            .map(({key, pin}) => ({key, kind: 'pin', spot: pin, pin})),
    ];
}
