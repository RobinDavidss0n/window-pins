// Tests for the shell-free modules. Run: gjs -m tests/unit.js

import system from 'system';

import {assignMonitorIds, defaultSetupName, logicalMonitorId, monitorBaseId, setupKeyOf}
    from '../src/lib/setup.js';
import {atSpot, fitsMaximized, landedAt, sameRect, toAbsolute, toRelative} from '../src/lib/geometry.js';
import {isAppWindow} from '../src/lib/filter.js';
import {
    assignPins, chooseClosedSpot, decideNewWindow, exactTitlePinsSkipped, pinsSharingPlace, planPins,
    planRestore, titleSimilarity, titlesAlike,
} from '../src/lib/matching.js';
import {pinnedLabel} from '../src/lib/labels.js';
import {MonitorSettler, PlacementCheck, QuietTimer, maySave} from '../src/lib/timing.js';
import {
    CLOSED_MAX_AGE_MS, addClosedEntries, closeStaleOpenWindows, emptyState, heldPinIds, newPinId,
    normalizeState, pruneState,
} from '../src/lib/state.js';

let passed = 0;
const failures = [];

function test(name, fn) {
    try {
        fn();
        passed++;
    } catch (e) {
        failures.push(`${name}: ${e.message}`);
    }
}

function eq(actual, expected, what = '') {
    const a = JSON.stringify(actual);
    const b = JSON.stringify(expected);
    if (a !== b)
        throw new Error(`${what} expected ${b}, got ${a}`);
}

// A fake clock for the timers.
class FakeTimers {
    constructor() {
        this.now = 0;
        this._next = 1;
        this._pending = new Map();
    }

    add(ms, fn) {
        const handle = {id: this._next++};
        this._pending.set(handle.id, {at: this.now + ms, fn});
        return handle;
    }

    remove(handle) {
        this._pending.delete(handle.id);
    }

    advance(ms) {
        const end = this.now + ms;
        for (;;) {
            let first = null;
            for (const [id, t] of this._pending) {
                if (t.at <= end && (!first || t.at < first[1].at))
                    first = [id, t];
            }
            if (!first)
                break;
            this._pending.delete(first[0]);
            this.now = first[1].at;
            first[1].fn();
        }
        this.now = end;
    }
}

// --- setup.js ---------------------------------------------------------------

test('monitor id uses vendor, product and serial, never the connector', () => {
    eq(monitorBaseId({vendor: 'PHL', product: '27E1N', serial: 'X1', connector: 'DP-1'}), 'PHL:27E1N:X1');
});

test('empty and zero serials are left out', () => {
    eq(monitorBaseId({vendor: 'BOE', product: '0x0bca', serial: ''}), 'BOE:0x0bca');
    eq(monitorBaseId({vendor: 'BOE', product: '0x0bca', serial: '0x00000000'}), 'BOE:0x0bca');
    eq(monitorBaseId({vendor: 'BOE', product: '0x0bca', serial: '0'}), 'BOE:0x0bca');
});

test('same monitors on other connectors give the same setup key', () => {
    const home = [
        {vendor: 'PHL', product: 'A', serial: '1', connector: 'DP-1'},
        {vendor: 'PHL', product: 'B', serial: '2', connector: 'DP-2'},
        {vendor: 'BOE', product: 'P', serial: '', connector: 'eDP-1'},
    ];
    const replugged = [
        {vendor: 'BOE', product: 'P', serial: '', connector: 'eDP-2'},
        {vendor: 'PHL', product: 'B', serial: '2', connector: 'DP-5'},
        {vendor: 'PHL', product: 'A', serial: '1', connector: 'HDMI-1'},
    ];
    eq(setupKeyOf(assignMonitorIds(home)), setupKeyOf(assignMonitorIds(replugged)));
});

test('identical monitors without serials are told apart by connector order', () => {
    const ids = assignMonitorIds([
        {vendor: 'X', product: 'Y', serial: '', connector: 'DP-2'},
        {vendor: 'X', product: 'Y', serial: '', connector: 'DP-1'},
        {vendor: 'Z', product: 'Q', serial: '9', connector: 'DP-3'},
    ]);
    eq(ids, ['X:Y#2', 'X:Y#1', 'Z:Q:9']);
});

test('logical monitor id joins mirrored monitors', () => {
    eq(logicalMonitorId(['b', 'a']), 'a = b');
    eq(logicalMonitorId(['a']), 'a');
});

test('default setup names', () => {
    eq(defaultSetupName([{builtin: true}]), 'Laptop only');
    eq(defaultSetupName([{builtin: false}]), '1 monitor');
    eq(defaultSetupName([{builtin: true}, {}, {}]), '3 monitors');
    eq(defaultSetupName([{}, {}, {}], ['3 monitors']), '3 monitors (2)');
    eq(defaultSetupName([{}, {}, {}], ['3 monitors', '3 monitors (2)']), '3 monitors (3)');
});

// --- geometry.js ------------------------------------------------------------

const area = {x: 1920, y: 32, width: 2560, height: 1408};

test('relative and back gives the same rect', () => {
    const frame = {x: 2000, y: 100, width: 800, height: 600};
    const rel = toRelative(frame, area);
    eq(rel, {x: 80, y: 68, width: 800, height: 600, areaWidth: 2560, areaHeight: 1408});
    eq(toAbsolute(rel, area), frame);
});

// GNOME keeps a window inside the work area when it is moved, so a target
// outside it could never be reached: the window would never be found on
// its spot. Saved spots outside their work area come from frames GNOME
// reported while a window's app had not drawn it yet after a monitor
// change (y -32 under the top bar, a frame as wide as two monitors).
for (const [name, rel, onArea, maximized, expected] of [
    ['a rect partly left of the work area is moved inside it',
        {x: -50, y: 10, width: 800, height: 600, areaWidth: 2560, areaHeight: 1408},
        {x: 0, y: 32, width: 2560, height: 1408}, 0, {x: 0, y: 42, width: 800, height: 600}],
    ['a rect above the work area (y -32, under the top bar) is moved down into it',
        {x: 300, y: -32, width: 500, height: 400, areaWidth: 1920, areaHeight: 1048},
        {x: 0, y: 32, width: 1920, height: 1048}, 0, {x: 300, y: 32, width: 500, height: 400}],
    ['a rect past the right and bottom edges is moved back inside',
        {x: 1700, y: 900, width: 500, height: 400, areaWidth: 1920, areaHeight: 1048},
        {x: 0, y: 32, width: 1920, height: 1048}, 0, {x: 1420, y: 680, width: 500, height: 400}],
    ['a rect wider than the work area gets its width, at its left edge',
        {x: 200, y: 100, width: 4096, height: 800, areaWidth: 1536, areaHeight: 928},
        {x: 0, y: 32, width: 1536, height: 928}, 0, {x: 0, y: 132, width: 1536, height: 800}],
    ['a rect higher than the work area gets its height, at its top',
        {x: 50, y: -32, width: 900, height: 1152, areaWidth: 1920, areaHeight: 1120},
        {x: 0, y: 32, width: 1920, height: 1120}, 0, {x: 50, y: 32, width: 900, height: 1120}],
    ['maximized vertically: an x past the right edge is moved inside',
        {x: 1000, y: 0, width: 640, height: 1024, areaWidth: 1280, areaHeight: 1024},
        {x: 1920, y: 0, width: 1280, height: 1024}, 2, {x: 2560, y: 0, width: 640, height: 1024}],
    ['fully maximized: a normal size bigger than the work area is limited to it',
        {x: 0, y: -32, width: 1920, height: 1080, areaWidth: 1920, areaHeight: 1048},
        {x: 0, y: 32, width: 1920, height: 1048}, 3, {x: 0, y: 32, width: 1920, height: 1048}],
]) {
    test(`toAbsolute on a work area of the same size: ${name}`, () => {
        eq(toAbsolute(rel, onArea, maximized), expected);
    });
}

test('rect moves with the monitor to another position', () => {
    const rel = toRelative({x: 2000, y: 100, width: 800, height: 600}, area);
    eq(toAbsolute(rel, {...area, x: 0, y: 0}), {x: 80, y: 68, width: 800, height: 600});
});

test('other area size scales and clamps', () => {
    const rel = {x: 1280, y: 704, width: 1280, height: 704, areaWidth: 2560, areaHeight: 1408};
    eq(toAbsolute(rel, {x: 0, y: 0, width: 1280, height: 704}), {x: 640, y: 352, width: 640, height: 352});
    const big = {x: 0, y: 0, width: 3000, height: 2000, areaWidth: 1000, areaHeight: 1000};
    eq(toAbsolute(big, {x: 0, y: 0, width: 1200, height: 900}), {x: 0, y: 0, width: 1200, height: 900});
});

for (const [name, rel, onArea, maximized, expected] of [
    ['maximized vertically: x and width from the rect, y and height from the work area',
        {x: 0, y: 100, width: 640, height: 700, areaWidth: 1280, areaHeight: 1024},
        {x: 1920, y: 0, width: 1280, height: 1024}, 2, {x: 1920, y: 0, width: 640, height: 1024}],
    ['maximized horizontally: y and height from the rect, x and width from the work area',
        {x: 300, y: 200, width: 900, height: 500, areaWidth: 1280, areaHeight: 1024},
        {x: 1920, y: 0, width: 1280, height: 1024}, 1, {x: 1920, y: 200, width: 1280, height: 500}],
    ['maximized vertically on a work area of another size: x and width scaled',
        {x: 640, y: 50, width: 640, height: 900, areaWidth: 1280, areaHeight: 1024},
        {x: 0, y: 32, width: 1920, height: 1048}, 2, {x: 960, y: 32, width: 960, height: 1048}],
    ['fully maximized: the rect is its normal size and is kept',
        {x: 80, y: 68, width: 800, height: 600, areaWidth: 2560, areaHeight: 1408},
        area, 3, {x: 2000, y: 100, width: 800, height: 600}],
]) {
    test(`toAbsolute: ${name}`, () => {
        eq(toAbsolute(rel, onArea, maximized), expected);
    });
}

test('sameRect tolerance', () => {
    eq(sameRect({x: 0, y: 0, width: 10, height: 10}, {x: 2, y: -2, width: 12, height: 8}), true);
    eq(sameRect({x: 0, y: 0, width: 10, height: 10}, {x: 3, y: 0, width: 10, height: 10}), false);
});

test('landedAt: exact position, size rounded to character cells', () => {
    const target = {x: 1920, y: 0, width: 640, height: 1024};
    eq(landedAt({x: 1920, y: 0, width: 630, height: 1020}, target), true);
    eq(landedAt({x: 1925, y: 0, width: 640, height: 1024}, target), false);
    eq(landedAt({x: 1920, y: 0, width: 400, height: 1024}, target), false);
});

test('atSpot: monitor, maximize state and, unless fully maximized, the frame', () => {
    const target = {x: 1920, y: 0, width: 640, height: 1024};
    const half = {monitor: 1, target, maximized: 2, fullscreen: false};
    const win = (over = {}) => ({monitor: 1, frame: {...target}, maximized: 2, fullscreen: false, ...over});
    eq(atSpot(win(), half), true);
    eq(atSpot(win({frame: {...target, width: 630}}), half), true, 'size rounded:');
    eq(atSpot(win({maximized: 0}), half), false, 'tile lost:');
    eq(atSpot(win({monitor: 0}), half), false, 'other monitor:');
    eq(atSpot(win({frame: {...target, x: 2000}}), half), false, 'moved:');
    eq(atSpot(win({frame: {...target, width: 1280}}), half), false, 'resized:');
    const full = {monitor: 1, target, maximized: 3, fullscreen: false};
    eq(atSpot(win({maximized: 3, frame: {x: 1920, y: 32, width: 1280, height: 992}}), full), true);
    eq(atSpot(win({maximized: 0}), full), false, 'not maximized:');
    const fs = {monitor: 1, target, maximized: 0, fullscreen: true};
    eq(atSpot(win({maximized: 0, fullscreen: true, frame: {x: 1920, y: 0, width: 1280, height: 1024}}), fs), true);
    eq(atSpot(win({maximized: 0}), fs), false, 'not fullscreen:');
});

// A frame Mutter reports for a maximized window right after a monitor change
// can still be the one its app drew on the old monitor.
const areaA = {x: 0, y: 32, width: 1920, height: 1048};
const areaB = {x: 1920, y: 0, width: 1280, height: 1024};
for (const [name, frame, maximized, onArea, fits] of [
    ['not maximized: any frame fits', {x: 300, y: 300, width: 500, height: 400}, 0, areaA, true],
    ['vertically: the work area\'s y and height fit, x and width are free',
        {x: 1920, y: 0, width: 640, height: 1024}, 2, areaB, true],
    ['vertically: y 2 px and a height up to 16 px off fit (apps round their size)',
        {x: 1920, y: 2, width: 640, height: 1008}, 2, areaB, true],
    ['vertically: a height 17 px short does not fit', {x: 1920, y: 0, width: 640, height: 1007}, 2, areaB, false],
    ['vertically: y 3 px off does not fit', {x: 1920, y: 3, width: 640, height: 1024}, 2, areaB, false],
    ['vertically: a frame from a monitor without a top bar does not fit',
        {x: 0, y: 0, width: 960, height: 1048}, 2, areaA, false],
    ['horizontally: the work area\'s x and width fit, y and height are free',
        {x: 1920, y: 300, width: 1280, height: 500}, 1, areaB, true],
    ['horizontally: x off the work area does not fit', {x: 1950, y: 300, width: 1280, height: 500}, 1, areaB, false],
    ['fully maximized: the work area fits', {x: 0, y: 32, width: 1920, height: 1048}, 3, areaA, true],
    ['fully maximized: a frame as wide as two monitors does not fit',
        {x: 0, y: 32, width: 4096, height: 1048}, 3, areaA, false],
]) {
    test(`fitsMaximized: ${name}`, () => {
        eq(fitsMaximized(frame, maximized, onArea), fits);
    });
}

// The target of a spot maximized in one direction spans the work area there
// (toAbsolute), so only the other direction tells two frames apart.
const halfTarget = {x: 1920, y: 0, width: 640, height: 1024};
const bandTarget = {x: 1920, y: 300, width: 1280, height: 500};
for (const [name, frame, maximized, target, landed, exact] of [
    ['maximized vertically: the frame at the target is on the spot',
        halfTarget, 2, halfTarget, true, true],
    ['maximized vertically: y and height do not count',
        {x: 1920, y: 200, width: 640, height: 600}, 2, halfTarget, true, true],
    ['maximized vertically: x 3 px off is not on the spot',
        {...halfTarget, x: 1923}, 2, halfTarget, false, false],
    ['maximized vertically: a width rounded by the app is on the spot once landed, not exactly',
        {...halfTarget, width: 630}, 2, halfTarget, true, false],
    ['maximized vertically: a width 17 px off is not on the spot',
        {...halfTarget, width: 623}, 2, halfTarget, false, false],
    ['maximized horizontally: x and width do not count',
        {x: 2000, y: 300, width: 900, height: 500}, 1, bandTarget, true, true],
    ['maximized horizontally: y 3 px off is not on the spot',
        {...bandTarget, y: 303}, 1, bandTarget, false, false],
    ['not maximized: 2 px off in every direction is on the spot, exactly too',
        {x: 302, y: 298, width: 502, height: 398}, 0, {x: 300, y: 300, width: 500, height: 400}, true, true],
    ['not maximized: a size rounded by the app is on the spot once landed, not exactly',
        {x: 300, y: 300, width: 490, height: 400}, 0, {x: 300, y: 300, width: 500, height: 400}, true, false],
]) {
    test(`atSpot: ${name}`, () => {
        const actual = {monitor: 1, frame, maximized, fullscreen: false};
        const wanted = {monitor: 1, target, maximized, fullscreen: false};
        eq([atSpot(actual, wanted), atSpot(actual, wanted, {exact: true})], [landed, exact]);
    });
}

test('atSpot: takes frames whose fields are not their own, like Mutter\'s rectangles', () => {
    const frame = Object.create({x: 1920, y: 0, width: 640, height: 1024});
    const actual = {monitor: 1, frame, maximized: 2, fullscreen: false};
    const wanted = {monitor: 1, target: halfTarget, maximized: 2, fullscreen: false};
    eq([atSpot(actual, wanted), atSpot(actual, wanted, {exact: true})], [true, true]);
});

// --- filter.js --------------------------------------------------------------

const normal = {
    normalType: true, overrideRedirect: false, skipTaskbar: false, transient: false,
    wmClass: 'org.gnome.TextEditor', gtkAppId: null, title: 'notes.txt',
};

test('normal app windows are placed; others are not', () => {
    eq(isAppWindow(normal), true);
    eq(isAppWindow({...normal, normalType: false}), false);
    eq(isAppWindow({...normal, overrideRedirect: true}), false);
    eq(isAppWindow({...normal, skipTaskbar: true}), false);
    eq(isAppWindow({...normal, transient: true}), false);
    eq(isAppWindow({...normal, wmClass: 'com.rastersoft.ding'}), false);
    eq(isAppWindow({...normal, wmClass: 'gjs', gtkAppId: 'com.rastersoft.ding'}), false);
    eq(isAppWindow({...normal, title: '@!0,0;BDHF'}), false);
});

// --- matching.js ------------------------------------------------------------

const spot = (monitor = 'M1') => ({
    monitor, workspace: 0, maximized: 0, fullscreen: false,
    rect: {x: 0, y: 0, width: 100, height: 100, areaWidth: 1000, areaHeight: 1000},
});
const pin = (id, wmClass, title, setupKey = 'S') => ({id, wmClass, title, setupKey, ...spot()});

test('pin with the same title wins over an earlier pin of the app', () => {
    const pins = [pin('a', 'chrome', 'Mail'), pin('b', 'chrome', 'Calendar')];
    const got = assignPins([{key: '1', wmClass: 'chrome', title: 'Calendar'}], pins);
    eq(got.get('1').id, 'b');
});

test('without a title match and nothing in common the oldest free pin is taken', () => {
    const pins = [pin('a', 'chrome', 'Mail'), pin('b', 'chrome', 'Calendar')];
    const got = assignPins([{key: '1', wmClass: 'chrome', title: 'New Tab'}], pins);
    eq(got.get('1').id, 'a');
    const got2 = assignPins([{key: '1', wmClass: 'chrome', title: 'New Tab'}], pins, new Set(['a']));
    eq(got2.get('1').id, 'b');
});

test('title similarity counts shared words', () => {
    eq(titleSimilarity('NOTE - RD - work - Obsidian 1.15.1', 'NOTE - HA - personal - Obsidian 1.15.1'), 3);
    eq(titleSimilarity('Todo - RD - work - Obsidian 1.15.1', 'NOTE - RD - work - Obsidian 1.15.1'), 4);
    eq(titleSimilarity('a a b', 'a b'), 2);
    eq(titleSimilarity(null, 'x'), 0);
    eq(titleSimilarity('Inbox (3)', 'inbox'), 1);
});

test('without a title match the free pin with the most similar title is taken', () => {
    const pins = [
        pin('ha', 'obsidian', 'NOTE - HA - personal - Obsidian 1.15.1'),
        pin('rd', 'obsidian', 'NOTE - RD - work - Obsidian 1.15.1'),
    ];
    // Another note open in the work vault goes to the work vault's pin.
    const got = assignPins([{key: '1', wmClass: 'obsidian', title: 'Meeting - RD - work - Obsidian 1.15.1'}], pins);
    eq(got.get('1').id, 'rd');
    const mail = [
        pin('home', 'chrome', 'Gmail - Inbox - someone@example.com - Gmail'),
        pin('work', 'chrome', 'Gmail - Inbox - someone@example.org - Example AB e-post'),
    ];
    const got2 = assignPins([{key: '1', wmClass: 'chrome',
        title: 'Gmail - Inbox (12) - someone@example.org - Example AB e-post'}], mail);
    eq(got2.get('1').id, 'work');
    // The work pin held: the window takes the other one anyway.
    const got3 = assignPins([{key: '1', wmClass: 'obsidian', title: 'X - RD - work'}], pins, new Set(['rd']));
    eq(got3.get('1').id, 'ha');
});

test('an exact-title pin takes only windows with its title', () => {
    const exact = {...pin('a', 'obsidian', 'NOTE - RD - work'), exactTitle: true};
    const other = pin('b', 'obsidian', 'NOTE - HA - personal');
    eq(assignPins([{key: '1', wmClass: 'obsidian', title: 'NOTE - RD - work'}], [exact, other]).get('1').id, 'a');
    // A similar title falls back to the other pin, not the exact-title one.
    eq(assignPins([{key: '1', wmClass: 'obsidian', title: 'Todo - RD - work'}], [exact, other]).get('1').id, 'b');
    eq(assignPins([{key: '1', wmClass: 'obsidian', title: 'Todo - RD - work'}], [exact]).size, 0);
    const window = {wmClass: 'obsidian', title: 'Todo - RD - work'};
    eq(exactTitlePinsSkipped(window, [exact, other], new Set()).map(p => p.id), ['a']);
    eq(exactTitlePinsSkipped(window, [exact, other], new Set(['a'])), []);
    eq(exactTitlePinsSkipped({...window, title: 'NOTE - RD - work'}, [exact], new Set()), []);
    eq(decideNewWindow({window: {key: '1', ...window}, pins: [exact], held: new Set(),
        remember: false, closed: [], setupKey: 'S'}), null);
});

test('similarity ties go to the oldest pin', () => {
    const pins = [pin('old', 'app', 'one shared'), pin('new', 'app', 'two shared')];
    eq(assignPins([{key: '1', wmClass: 'app', title: 'shared'}], pins).get('1').id, 'old');
});

test('one window per pin; exact titles are matched before fallbacks', () => {
    const pins = [pin('a', 'chrome', 'Mail'), pin('b', 'chrome', 'Calendar')];
    const windows = [
        {key: '1', wmClass: 'chrome', title: 'Something'},
        {key: '2', wmClass: 'chrome', title: 'Mail'},
        {key: '3', wmClass: 'chrome', title: 'Other'},
    ];
    const got = assignPins(windows, pins);
    eq(got.get('2').id, 'a');
    eq(got.get('1').id, 'b');
    eq(got.has('3'), false);
});

test('pins of other apps and windows without wm_class are not matched', () => {
    const pins = [pin('a', 'firefox', 'Mail')];
    eq(assignPins([{key: '1', wmClass: 'chrome', title: 'Mail'}], pins).size, 0);
    eq(assignPins([{key: '1', wmClass: null, title: 'Mail'}], pins).size, 0);
});

test('a held pin is not taken even by an exact title', () => {
    const pins = [pin('a', 'chrome', 'Mail')];
    eq(assignPins([{key: '1', wmClass: 'chrome', title: 'Mail'}], pins, new Set(['a'])).size, 0);
});

test('closed spot: same title in this setup, nothing for an unrelated title', () => {
    const entries = [
        {title: 'A', setupKey: 'S', closedAt: 10, ...spot('a')},
        {title: 'B', setupKey: 'S', closedAt: 30, ...spot('b')},
        {title: 'A', setupKey: 'T', closedAt: 50, ...spot('c')},
    ];
    eq(chooseClosedSpot(entries, 'A', 'S').monitor, 'a');
    eq(chooseClosedSpot(entries, 'Z', 'S'), null);
    eq(chooseClosedSpot(entries, 'A', 'T').monitor, 'c');
    eq(chooseClosedSpot(entries, 'A', 'U'), null);
});

test('closed spot: else the most similar title in this setup, newest on a tie', () => {
    const entries = [
        {title: 'NOTE - RD - work - Obsidian', setupKey: 'S', closedAt: 10, ...spot('work')},
        {title: 'NOTE - HA - personal - Obsidian', setupKey: 'S', closedAt: 30, ...spot('home')},
        {title: 'Other - HA - personal - Obsidian', setupKey: 'S', closedAt: 20, ...spot('home-old')},
    ];
    eq(chooseClosedSpot(entries, 'Todo - RD - work - Obsidian', 'S').monitor, 'work');
    eq(chooseClosedSpot(entries, 'Todo - HA - personal - Obsidian', 'S').monitor, 'home');
    eq(chooseClosedSpot(entries, 'Unrelated', 'S'), null);
});

test('titles are alike when they share half the words of the shorter one', () => {
    eq(titlesAlike('Gmail', 'Gmail - Inkorgen (2) - name@work - Work e-post'), true);
    eq(titlesAlike('Settings review - personal - Obsidian 1.15.1', 'TODO - HA - personal - Obsidian 1.15.1'), true);
    eq(titlesAlike('Tibber vs own battery control', 'Desktop feed readability'), false);
    eq(titlesAlike('Machine upkeep and handoff audits', 'Slow tour steps and backups'), false);
    eq(titlesAlike('New session', 'Claude'), false);
    eq(titlesAlike(null, 'x'), false);
});

test('closed spot: a new Claude chat window does not take another chat\'s spot', () => {
    const entries = [
        {title: 'Desktop feed readability', setupKey: 'S', closedAt: 30, ...spot('feed')},
        {title: 'Machine upkeep and handoff audits', setupKey: 'S', closedAt: 20, ...spot('upkeep')},
        {title: 'Claude', setupKey: 'S', closedAt: 10, ...spot('blank')},
    ];
    eq(chooseClosedSpot(entries, 'Tibber vs own battery control', 'S'), null);
    eq(chooseClosedSpot(entries, 'New session', 'S'), null);
    eq(chooseClosedSpot(entries, 'Machine upkeep and handoff audits', 'S').monitor, 'upkeep');
    eq(chooseClosedSpot(entries, 'Machine upkeep audits', 'S').monitor, 'upkeep');
});

test('new window: pins take precedence over closed spots', () => {
    const closed = [{title: 'Mail', setupKey: 'S', closedAt: 1, ...spot('closed')}];
    const base = {window: {key: '1', wmClass: 'chrome', title: 'Mail'}, held: new Set(), closed, setupKey: 'S'};
    eq(decideNewWindow({...base, pins: [pin('a', 'chrome', 'X')], remember: true}).kind, 'pin');
    eq(decideNewWindow({...base, pins: [], remember: true}).kind, 'closed');
    eq(decideNewWindow({...base, pins: [], remember: false}), null);
    eq(decideNewWindow({...base, pins: [pin('a', 'chrome', 'X')], held: new Set(['a']), remember: true}).kind,
        'closed');
});

test('restore: remembered spot first, then held pin, then free pins', () => {
    const pins = [pin('a', 'chrome', 'Mail'), pin('b', 'chrome', 'Cal'), pin('c', 'code', 'proj')];
    const plan = planRestore([
        {key: '1', wmClass: 'chrome', title: 'Mail', spot: spot('remembered'), heldPinId: 'a'},
        {key: '2', wmClass: 'chrome', title: 'Mail', spot: null, heldPinId: null},
        {key: '3', wmClass: 'code', title: 'x', spot: null, heldPinId: 'c'},
        {key: '4', wmClass: 'term', title: 'x', spot: null, heldPinId: null},
    ], pins);
    const byKey = Object.fromEntries(plan.map(p => [p.key, p]));
    eq(byKey['1'].kind, 'remembered');
    eq(byKey['1'].spot.monitor, 'remembered');
    // Pin a is held by window 1, so window 2 falls back to pin b.
    eq(byKey['2'].pin.id, 'b');
    eq(byKey['3'].pin.id, 'c');
    eq(byKey['4'], undefined);
});

test('restore: a remembered window keeps its pin from the others; a removed pin counts as none', () => {
    const pins = [pin('a', 'chrome', 'Mail'), pin('b', 'chrome', 'Cal')];
    const plan = planRestore([
        {key: '1', wmClass: 'chrome', title: 'x', spot: spot('remembered'), heldPinId: 'a'},
        {key: '2', wmClass: 'chrome', title: 'Mail', spot: null, heldPinId: 'gone'},
    ], pins);
    eq(plan.map(p => [p.key, p.kind, p.pin?.id]), [['1', 'remembered', null], ['2', 'pin', 'b']]);
});

const win = (key, wmClass, title, heldPinId = null) => ({key, wmClass, title, heldPinId});
const pinsOf = plan => plan.map(p => [p.key, p.pin.id]);

test('put on pins: held pins first, then matching for the rest', () => {
    const pins = [pin('a', 'chrome', 'Mail - Work'), pin('b', 'chrome', 'Calendar - Work'),
        pin('c', 'code', 'proj')];
    // Window 1's title matches pin a exactly, but window 2 holds it.
    const plan = planPins([
        win('1', 'chrome', 'Mail - Work'),
        win('2', 'chrome', 'Something else', 'a'),
        win('3', 'code', 'other', 'c'),
    ], pins);
    eq(pinsOf(plan), [['1', 'b'], ['2', 'a'], ['3', 'c']]);
});

test('put on pins: windows without a pin are left out; no pin is given twice', () => {
    const pins = [pin('a', 'chrome', 'Mail')];
    const plan = planPins([
        win('1', 'chrome', 'Mail', 'a'),
        win('2', 'chrome', 'Mail', 'a'),
        win('3', 'chrome', 'Mail'),
        win('4', 'term', 'shell'),
        win('5', null, 'Mail'),
    ], pins);
    eq(pinsOf(plan), [['1', 'a']]);
});

test('put on pins: pins held by windows outside the plan are not given', () => {
    const pins = [pin('a', 'chrome', 'Mail'), pin('b', 'chrome', 'Cal')];
    eq(pinsOf(planPins([win('1', 'chrome', 'Mail')], pins, new Set(['a']))), [['1', 'b']]);
    eq(pinsOf(planPins([win('1', 'chrome', 'Mail', 'a')], pins, new Set(['a', 'b']))), []);
});

test('put on pins: an exact-title pin is only matched by its title, but kept by its holder', () => {
    const exact = {...pin('a', 'obsidian', 'NOTE - work'), exactTitle: true};
    eq(pinsOf(planPins([win('1', 'obsidian', 'Todo - work')], [exact])), []);
    eq(pinsOf(planPins([win('1', 'obsidian', 'NOTE - work')], [exact])), [['1', 'a']]);
    eq(pinsOf(planPins([win('1', 'obsidian', 'Todo - work', 'a')], [exact])), [['1', 'a']]);
});

test('put on pins: a removed held pin falls back to matching', () => {
    const pins = [pin('b', 'chrome', 'Cal')];
    eq(pinsOf(planPins([win('1', 'chrome', 'Mail', 'gone')], pins)), [['1', 'b']]);
});

// Monitor A has the top bar; B is right of it.
const workAreas = {
    A: {x: 0, y: 32, width: 1920, height: 1048},
    B: {x: 1920, y: 0, width: 1280, height: 1024},
};
const placeOn = (over = {}) => ({
    monitor: 'A', workspace: 1, maximized: 0, fullscreen: false,
    ...over,
    rect: {x: 100, y: 100, width: 800, height: 600, areaWidth: 1920, areaHeight: 1048, ...over.rect},
});
const leftHalf = {x: 0, y: 0, width: 960, height: 1048};

for (const [name, spotOver, pinOver, same] of [
    ['a pin with the same rect, monitor and workspace shares the place', {}, {}, true],
    ['a rect within 2 px in every direction is the same place', {},
        {rect: {x: 102, y: 98, width: 802, height: 598}}, true],
    ['a rect 3 px off is another place', {}, {rect: {x: 103}}, false],
    ['an overlapping pin is another place', {}, {rect: {x: 300}}, false],
    ['a pin on another monitor is another place', {}, {monitor: 'B'}, false],
    ['a pin on another workspace is another place', {}, {workspace: 2}, false],
    ['a pin on all workspaces shares the place on any workspace', {}, {workspace: -1}, true],
    ['a window on all workspaces shares the place of a pin on any workspace', {workspace: -1},
        {workspace: 2}, true],
    ['a pin saved on a work area of another size is compared at this size', {},
        {rect: {x: 200, y: 200, width: 1600, height: 1200, areaWidth: 3840, areaHeight: 2096}}, true],
    ['the other half of a monitor is another place', {maximized: 2, rect: leftHalf},
        {maximized: 2, rect: {...leftHalf, x: 960}}, false],
    ['maximized vertically on the same half is the same place, whatever height was saved',
        {maximized: 2, rect: leftHalf}, {maximized: 2, rect: {...leftHalf, y: 200, height: 500}}, true],
    ['maximized horizontally on the same band is the same place, whatever width was saved',
        {maximized: 1, rect: {x: 0, y: 0, width: 1920, height: 524}},
        {maximized: 1, rect: {x: 300, y: 0, width: 900, height: 524}}, true],
    ['two fully maximized pins share the place, whatever their normal size', {maximized: 3},
        {maximized: 3, rect: {x: 500, width: 300}}, true],
    ['a fully maximized pin and one at its normal size are different places', {maximized: 3}, {}, false],
    ['two fullscreen pins on one monitor share the place', {fullscreen: true},
        {fullscreen: true, rect: {x: 500}}, true],
    ['a fullscreen pin and one that is not are different places', {fullscreen: true}, {}, false],
]) {
    test(`same place: ${name}`, () => {
        const other = {id: 'other', wmClass: 'app', title: 't', setupKey: 'S', ...placeOn(pinOver)};
        eq(pinsSharingPlace(placeOn(spotOver), [other], workAreas).map(p => p.id), same ? ['other'] : []);
    });
}

test('same place: the window\'s own pin does not count; every other pin there does, in order', () => {
    const at = id => ({id, wmClass: 'app', title: id, setupKey: 'S', ...placeOn()});
    const pins = [at('one'), at('own'), {...at('elsewhere'), ...placeOn({rect: {x: 900}})}, at('two')];
    eq(pinsSharingPlace(placeOn(), pins, workAreas, 'own').map(p => p.id), ['one', 'two']);
    eq(pinsSharingPlace(placeOn(), [at('own')], workAreas, 'own'), []);
    eq(pinsSharingPlace(placeOn(), [], workAreas), []);
});

// --- labels.js --------------------------------------------------------------

const clockify = {wmClass: 'chrome-clockify', appName: 'Clockify', title: 'Clockify'};
const inbox = {wmClass: 'chrome', appName: 'Google Chrome', title: 'Inbox - Gmail'};
for (const [name, args, expected] of [
    ['pinned where no other pin is', {moved: false, samePlace: []}, 'Pinned'],
    ['pin moved where no other pin is', {moved: true, samePlace: []}, 'Pin moved'],
    ['pinned where a pin of another app is: named by its app',
        {moved: false, samePlace: [clockify]}, 'Pinned · same place as the Clockify pin'],
    ['pin moved where a pin of another app is',
        {moved: true, samePlace: [clockify]}, 'Pin moved · same place as the Clockify pin'],
    ['pinned where a pin of the same app is: named by its title',
        {moved: false, samePlace: [inbox]}, 'Pinned · same place as the "Inbox - Gmail" pin'],
    ['a long title is shortened',
        {moved: false, samePlace: [{...inbox, title: 'Gmail - Inbox (12) - someone@example.org - Example AB e-post'}]},
        'Pinned · same place as the "Gmail - Inbox (12) - someone@…" pin'],
    ['a pin of the same app without a title is named by its app',
        {moved: false, samePlace: [{...inbox, title: ''}]}, 'Pinned · same place as the Google Chrome pin'],
    ['pinned where two other pins are', {moved: false, samePlace: [clockify, inbox]},
        'Pinned · same place as 2 other pins'],
    ['pin moved where three other pins are', {moved: true, samePlace: [clockify, inbox, clockify]},
        'Pin moved · same place as 3 other pins'],
]) {
    test(`pinned label: ${name}`, () => {
        eq(pinnedLabel({wmClass: 'chrome', ...args}), expected);
    });
}

// --- timing.js --------------------------------------------------------------

test('quiet timer waits for quiet', () => {
    const t = new FakeTimers();
    let done = 0;
    const q = new QuietTimer(t, {quiet: 1000, onDone: () => done++});
    q.poke();
    t.advance(900);
    q.poke();
    t.advance(900);
    eq(done, 0);
    t.advance(100);
    eq(done, 1);
    eq(q.active, false);
    t.advance(5000);
    eq(done, 1);
});

test('quiet timer gives up waiting at max', () => {
    const t = new FakeTimers();
    let done = 0;
    const q = new QuietTimer(t, {quiet: 1000, max: 3000, onDone: () => done++});
    q.poke();
    for (let i = 0; i < 10; i++) {
        t.advance(500);
        if (q.active)
            q.poke();
    }
    eq(done, 1);
    eq(t.now, 5000);
});

test('title waiter: Chrome-like title change after mapping', () => {
    const t = new FakeTimers();
    let doneAt = -1;
    const q = new QuietTimer(t, {quiet: 1000, max: 3000, onDone: () => (doneAt = t.now)});
    q.poke(); // shown
    t.advance(200);
    q.poke(); // title changed
    t.advance(2000);
    eq(doneAt, 1200);
});

test('cancelled timer never fires', () => {
    const t = new FakeTimers();
    let done = 0;
    const q = new QuietTimer(t, {quiet: 1000, max: 3000, onDone: () => done++});
    q.poke();
    q.cancel();
    t.advance(10000);
    eq(done, 0);
});

test('monitor settler: one start and one settle per burst', () => {
    const t = new FakeTimers();
    const events = [];
    const s = new MonitorSettler(t, {
        delay: 1500,
        onStart: () => events.push(`start@${t.now}`),
        onSettled: () => events.push(`settled@${t.now}`),
    });
    s.poke();
    t.advance(400);
    s.poke();
    t.advance(1000);
    s.poke();
    eq(s.settling, true);
    t.advance(1499);
    eq(s.settling, true);
    t.advance(1);
    eq(events, ['start@0', 'settled@2900']);
    eq(s.settling, false);
    s.poke();
    t.advance(2000);
    eq(events, ['start@0', 'settled@2900', 'start@2900', 'settled@4400']);
});

// A window as PlacementCheck sees it: its frame, whether it is on the shown
// workspace and on its spot. `request`: it was moved to `checkTarget`
// ({maximizeLater}); left out: it was found on its spot; null: it was not
// placed (settling after a monitor change). Placing it again puts its
// frame on the target at once, unless `again` changes that.
const checkTarget = {x: 1920, y: 0, width: 640, height: 1024};
function placed(t, {
    visible = true, atSpot: at = true, again = 'moved', frame = checkTarget, request, maximize = () => {},
} = {}) {
    const w = {visible, at, again, target: checkTarget, frame: {...frame}, events: [], placedAgain: 0};
    const first = request === null ? null
        : request === undefined ? {result: 'already-there', target: checkTarget, maximizeLater: 0}
            : {result: 'moved', target: checkTarget, maximizeLater: request.maximizeLater ?? 0};
    w.check = new PlacementCheck(t, first, {
        frame: () => w.frame,
        isVisible: () => w.visible,
        isAtSpot: () => w.at,
        placeAgain: () => {
            w.placedAgain++;
            w.events.push(`again@${t.now}`);
            const result = typeof w.again === 'function' ? w.again() : w.again;
            return {result, target: checkTarget, maximizeLater: 0};
        },
        maximize: flags => {
            w.events.push(`maximize ${flags}@${t.now}`);
            maximize(flags);
        },
        onDeferred: () => w.events.push(`deferred@${t.now}`),
        onDone: outcome => w.events.push(`${outcome}@${t.now}`),
    });
    return w;
}

test('placement check: a window on the shown workspace is checked after 1 s of quiet', () => {
    const t = new FakeTimers();
    const w = placed(t);
    w.check.changed();
    t.advance(600);
    w.check.changed(); // the client acks its new size
    t.advance(5000);
    eq(w.events, ['confirmed@1600']);
});

test('placement check: a frame that keeps changing is checked 2 s after the wait started', () => {
    const t = new FakeTimers();
    const w = placed(t);
    w.check.changed();
    for (let i = 0; i < 10; i++) {
        t.advance(300);
        w.check.changed();
    }
    eq(w.events, ['confirmed@2000']);
});

test('placement check: held back without a timeout while the workspace is hidden', () => {
    const t = new FakeTimers();
    const w = placed(t, {visible: false});
    w.check.changed();
    t.advance(60000);
    w.check.changed();
    eq(w.events, ['deferred@0'], 'hidden for a minute:');
    w.visible = true;
    w.check.changed(); // its workspace is shown
    t.advance(5000);
    eq(w.events, ['deferred@0', 'confirmed@61000']);
});

test('placement check: once started, the wait runs to the end when hidden again', () => {
    const t = new FakeTimers();
    const w = placed(t);
    w.check.changed();
    w.visible = false;
    t.advance(500);
    w.check.changed();
    t.advance(5000);
    eq(w.events, ['confirmed@1500']);
});

test('placement check: off its spot, placed again once, then confirmed', () => {
    const t = new FakeTimers();
    const w = placed(t, {atSpot: false, again: () => {
        w.at = true;
        return 'moved';
    }});
    w.check.changed();
    t.advance(5000);
    eq(w.events, ['again@1000', 'confirmed@2000']);
});

test('placement check: off its spot twice, placed again only once, then given up', () => {
    const t = new FakeTimers();
    const w = placed(t, {atSpot: false});
    w.check.changed();
    t.advance(10000);
    eq(w.events, ['again@1000', 'missed@2000']);
    eq(w.check.active, false);
});

test('placement check: placed again onto a hidden workspace waits for it again', () => {
    const t = new FakeTimers();
    const w = placed(t, {atSpot: false, again: () => {
        w.visible = false;
        return 'moved';
    }});
    w.check.changed();
    t.advance(10000);
    eq(w.events, ['again@1000', 'deferred@1000']);
    w.at = true;
    w.visible = true;
    w.check.changed();
    t.advance(5000);
    eq(w.events, ['again@1000', 'deferred@1000', 'confirmed@11000']);
});

// After a monitor change, a window already on its spot is checked too: a
// Chrome app window on a hidden workspace moves itself once it is shown.
test('placement check: a window found on its spot that moves itself once shown is placed back once', () => {
    const t = new FakeTimers();
    const w = placed(t, {visible: false, again: () => {
        w.at = true;
        return 'moved';
    }});
    w.check.changed();
    t.advance(60000);
    eq(w.events, ['deferred@0'], 'on its spot, hidden:');
    w.visible = true;
    w.check.changed(); // its workspace is shown
    t.advance(200);
    w.at = false;
    w.check.changed(); // the client moves the window
    t.advance(5000);
    eq(w.events, ['deferred@0', 'again@61200', 'confirmed@62200']);
    eq(w.placedAgain, 1);
});

test('placement check: placing again finds it there, or cannot place it', () => {
    let t = new FakeTimers();
    let w = placed(t, {atSpot: false, again: 'already-there'});
    w.check.changed();
    t.advance(5000);
    eq(w.events, ['again@1000', 'confirmed@1000']);
    t = new FakeTimers();
    w = placed(t, {atSpot: false, again: 'not-movable'});
    w.check.changed();
    t.advance(5000);
    eq(w.events, ['again@1000', 'missed@1000']);
});

test('placement check: cancelled, it never checks or calls back', () => {
    const t = new FakeTimers();
    const w = placed(t, {atSpot: false});
    w.check.changed();
    t.advance(500);
    w.check.cancel();
    w.check.changed();
    t.advance(10000);
    eq(w.events, []);
    eq(w.check.active, false);
});

// Waiting for the app: a Wayland app moves and resizes its window only when
// it draws it again, at times many seconds later, or once its workspace is
// shown.
const away = {x: 300, y: 300, width: 500, height: 400};

test('placement check: while the app has not moved the window it is neither checked nor placed again', () => {
    const t = new FakeTimers();
    const w = placed(t, {atSpot: false, frame: away, request: {maximizeLater: 2}});
    w.check.changed();
    t.advance(10000);
    w.check.changed(); // another workspace is shown and back
    t.advance(10000);
    eq(w.events, []);
    eq([w.check.active, w.check.pending], [true, true]);
});

test('placement check: a window that lands late is maximized as its spot is, then confirmed', () => {
    const t = new FakeTimers();
    const w = placed(t, {atSpot: false, frame: away, request: {maximizeLater: 2},
        maximize: () => (w.at = true)});
    w.check.changed();
    t.advance(29000);
    w.frame = {...w.target}; // the app draws it at last
    w.check.changed();
    t.advance(5000);
    eq(w.events, ['maximize 2@29000', 'confirmed@30000']);
    eq(w.check.pending, false);
});

test('placement check: a move that lands at once is not waited for, and is maximized at once', () => {
    const t = new FakeTimers();
    const w = placed(t, {atSpot: false, request: {maximizeLater: 2}, maximize: () => (w.at = true)});
    w.check.changed();
    t.advance(5000);
    eq(w.events, ['maximize 2@0', 'confirmed@1000']);
});

test('placement check: a window already on its spot right after the request is not waited for', () => {
    // A maximized window Mutter moved to another monitor at once.
    const t = new FakeTimers();
    const w = placed(t, {frame: {x: 1920, y: 0, width: 1280, height: 1024}, request: {}});
    w.check.changed();
    t.advance(5000);
    eq(w.events, ['confirmed@1000']);
});

test('placement check: an app that moves the window elsewhere gets it placed again once', () => {
    const t = new FakeTimers();
    const w = placed(t, {atSpot: false, frame: away, request: {}, again: () => {
        w.frame = {...w.target};
        w.at = true;
        return 'moved';
    }});
    w.check.changed();
    t.advance(3000);
    w.frame = {...away, x: 600}; // the app draws it, but not on its spot
    w.check.changed();
    t.advance(5000);
    eq(w.events, ['again@4000', 'confirmed@5000']);
});

// Only the first placement waits for the app. Once the app has answered it,
// or the window was found on its spot, the app is known to respond; placing
// it again can leave the frame as it is (GNOME keeps the window where it
// is, or the app refuses the size), and then no answer ever comes.
for (const [name, request] of [
    ['after a move the app answered', {}],
    ['after it was found on its spot', undefined],
]) {
    test(`placement check: placed again ${name}, it is given up after the quiet wait when its frame stays`, () => {
        const t = new FakeTimers();
        const w = placed(t, {atSpot: false, frame: away, request});
        w.check.changed();
        w.frame = {...away, x: 600}; // the app draws it, or moves it, off its spot
        w.check.changed();
        t.advance(1000);
        eq([w.events, w.check.pending], [['again@1000'], false], 'placed again:');
        t.advance(20000);
        eq(w.events, ['again@1000', 'missed@2000']);
        eq(w.check.active, false);
    });
}

test('placement check: changes seen while placing it again belong to the attempt before', () => {
    // Mutter emits workspace-changed and the like while the window is moved
    // to its spot's workspace, here a hidden one.
    const t = new FakeTimers();
    const w = placed(t, {atSpot: false, frame: away, request: {}, again: () => {
        w.visible = false;
        w.check.changed();
        return 'moved';
    }});
    w.check.changed();
    w.frame = {...away, x: 600};
    w.check.changed();
    t.advance(30000);
    eq(w.events, ['again@1000', 'deferred@1000'], 'hidden:');
    w.at = true;
    w.visible = true;
    w.check.changed(); // its workspace is shown
    t.advance(5000);
    eq(w.events, ['again@1000', 'deferred@1000', 'confirmed@31000']);
});

test('placement check: on a hidden workspace it waits for the app and for the workspace', () => {
    const t = new FakeTimers();
    const w = placed(t, {visible: false, atSpot: false, frame: away, request: {maximizeLater: 2},
        maximize: () => (w.at = true)});
    w.check.changed();
    t.advance(60000);
    eq(w.events, ['deferred@0'], 'hidden, app not responding:');
    w.visible = true;
    w.check.changed(); // its workspace is shown; the app still does not respond
    t.advance(60000);
    eq(w.events, ['deferred@0'], 'shown, app not responding:');
    w.frame = {...w.target};
    w.check.changed();
    t.advance(5000);
    eq(w.events, ['deferred@0', 'maximize 2@120000', 'confirmed@121000']);
});

test('placement check: an app that responds while the workspace is hidden is checked once it is shown', () => {
    const t = new FakeTimers();
    const w = placed(t, {visible: false, frame: away, request: {}});
    w.check.changed();
    w.frame = {...w.target};
    w.check.changed();
    t.advance(60000);
    eq(w.events, ['deferred@0']);
    w.visible = true;
    w.check.changed();
    t.advance(5000);
    eq(w.events, ['deferred@0', 'confirmed@61000']);
});

test('placement check: cancelled while waiting for the app, nothing happens when the window lands later', () => {
    // The user grabs it, the monitors change, or it closes.
    const t = new FakeTimers();
    const w = placed(t, {atSpot: false, frame: away, request: {maximizeLater: 2}});
    w.check.changed();
    t.advance(5000);
    w.check.cancel();
    w.frame = {...w.target};
    w.check.changed();
    t.advance(10000);
    eq(w.events, []);
    eq(w.check.active, false);
});

test('settle check: a window that was not placed has settled once quiet on the shown workspace', () => {
    const t = new FakeTimers();
    const w = placed(t, {atSpot: false, frame: away, request: null});
    w.check.changed();
    t.advance(600);
    w.check.changed(); // Mutter moved it off a monitor that went away
    t.advance(5000);
    eq(w.events, ['confirmed@1600']);
});

test('settle check: a window that was not placed, on a hidden workspace, settles only once shown', () => {
    const t = new FakeTimers();
    const w = placed(t, {visible: false, atSpot: false, frame: away, request: null});
    w.check.changed();
    t.advance(60000);
    eq(w.events, ['deferred@0']);
    w.visible = true;
    w.check.changed();
    t.advance(5000);
    eq(w.events, ['deferred@0', 'confirmed@61000']);
});


for (const [name, args, expected] of [
    ['a placed window that has settled may be saved', {tracked: true, layoutChanging: false, settled: true}, true],
    ['a new window not placed yet may not', {tracked: false, layoutChanging: false, settled: true}, false],
    ['nothing may be saved while the monitor layout changes',
        {tracked: true, layoutChanging: true, settled: true}, false],
    ['a window that has not settled may not', {tracked: true, layoutChanging: false, settled: false}, false],
]) {
    test(`may save: ${name}`, () => {
        eq(maySave(args), expected);
    });
}

// --- state.js ---------------------------------------------------------------

test('normalizeState drops malformed parts and keeps good ones', () => {
    const state = normalizeState({
        lastSetupKey: 'S',
        setups: {S: {name: 'Home', named: true, monitors: [{id: 'a'}, 5]}, T: 'x'},
        pins: [pin('a', 'chrome', 'Mail'), {id: 'b'}, pin('a', 'chrome', 'dup')],
        remember: {chrome: {appName: 'Chrome'}, code: 1},
        closed: {chrome: [{title: 'x', setupKey: 'S', closedAt: 1, ...spot()}, {title: 'bad'}]},
        openWindows: {12: {wmClass: 'chrome', spots: {S: spot(), T: {}}, pins: {S: 'a', T: 3}}},
    });
    eq(Object.keys(state.setups), ['S']);
    eq(state.setups.S.monitors, [{id: 'a', label: 'a', builtin: false}]);
    eq(state.pins.map(p => p.id), ['a']);
    eq(state.pins[0].exactTitle, false);
    eq(normalizeState({pins: [{...pin('x', 'a', 't'), exactTitle: true}]}).pins[0].exactTitle, true);
    eq(state.remember, {chrome: {appName: 'Chrome'}, code: {appName: 'code'}});
    eq(state.closed.chrome.length, 1);
    eq(Object.keys(state.openWindows['12'].spots), ['S']);
    eq(state.openWindows['12'].pins, {S: 'a'});
    eq(normalizeState(null), emptyState());
    eq(normalizeState('garbage'), emptyState());
});

test('prune drops old closed spots, apps switched off, dead windows, removed pins', () => {
    const now = 100 * CLOSED_MAX_AGE_MS;
    const state = emptyState();
    state.remember = {chrome: {appName: 'Chrome'}};
    state.closed = {
        chrome: [
            {title: 'old', setupKey: 'S', closedAt: now - CLOSED_MAX_AGE_MS - 1, ...spot()},
            {title: 'new', setupKey: 'S', closedAt: now - 1000, ...spot()},
        ],
        code: [{title: 'x', setupKey: 'S', closedAt: now, ...spot()}],
    };
    state.pins = [pin('a', 'chrome', 'Mail')];
    state.openWindows = {
        1: {wmClass: 'chrome', title: null, lastSeen: 0, spots: {}, pins: {S: 'a', T: 'gone'}},
        2: {wmClass: 'chrome', title: null, lastSeen: 0, spots: {}, pins: {}},
    };
    pruneState(state, {now, liveKeys: new Set(['1'])});
    eq(state.closed.chrome.map(e => e.title), ['new']);
    eq(state.closed.code, undefined);
    eq(Object.keys(state.openWindows), ['1']);
    eq(state.openWindows['1'].pins, {S: 'a'});
});

test('closed entries: one per title and setup, newest kept', () => {
    const state = emptyState();
    addClosedEntries(state, 'chrome', 'Mail', {S: {...spot('m1'), at: 5}, T: spot('m2')}, 10);
    addClosedEntries(state, 'chrome', 'Mail', {S: spot('m3')}, 20);
    addClosedEntries(state, 'chrome', 'Cal', {S: spot('m4')}, 30);
    const list = state.closed.chrome;
    eq(list.length, 3);
    eq(list.filter(e => e.setupKey === 'S' && e.title === 'Mail').map(e => e.monitor), ['m3']);
    eq('at' in list[0], false);
});

test('open windows of an earlier shell become closed windows for remembered apps', () => {
    const state = emptyState();
    state.remember = {obsidian: {appName: 'Obsidian'}};
    state.closed = {obsidian: [
        {title: 'Vault', setupKey: 'S', closedAt: 50, ...spot('older')},
        {title: 'Notes', setupKey: 'S', closedAt: 900, ...spot('newer')},
    ]};
    state.openWindows = {
        5: {wmClass: 'obsidian', title: 'Vault', lastSeen: 100,
            spots: {S: {...spot('m1'), at: 90}, T: {...spot('m2'), at: 120}}, pins: {}},
        6: {wmClass: 'obsidian', title: 'Notes', lastSeen: 500, spots: {S: spot('stale')}, pins: {}},
        7: {wmClass: 'chrome', title: 'Mail', lastSeen: 100, spots: {S: spot('c')}, pins: {}},
        8: {wmClass: 'obsidian', title: 'Empty', lastSeen: 100, spots: {}, pins: {}},
    };
    closeStaleOpenWindows(state, 1000);
    eq(state.openWindows, {});
    eq(state.closed.chrome, undefined);
    const byKey = Object.fromEntries(state.closed.obsidian.map(e => [`${e.title}/${e.setupKey}`, e]));
    // Replaces the older closed entry; time is the latest it was seen.
    eq([byKey['Vault/S'].monitor, byKey['Vault/S'].closedAt], ['m1', 120]);
    eq([byKey['Vault/T'].monitor, byKey['Vault/T'].closedAt], ['m2', 120]);
    // A newer closed entry with the same title wins over an older open one.
    eq(byKey['Notes/S'].monitor, 'newer');
    eq(byKey['Empty/S'], undefined);
    eq(chooseClosedSpot(state.closed.obsidian, 'Vault', 'S').monitor, 'm1');
});

test('held pins exclude the asking window and dead windows', () => {
    const state = emptyState();
    state.openWindows = {
        1: {pins: {S: 'a'}}, 2: {pins: {S: 'b'}}, 3: {pins: {S: 'c', T: 'd'}},
    };
    eq([...heldPinIds(state, 'S', new Set(['1', '2']), '2')], ['a']);
    eq([...heldPinIds(state, 'T', new Set(['1', '2', '3']))], ['d']);
});

test('pin ids are unique', () => {
    const ids = new Set();
    for (let i = 0; i < 500; i++)
        ids.add(newPinId(12345));
    eq(ids.size, 500);
});

// ---------------------------------------------------------------------------

for (const f of failures)
    print(`FAIL ${f}`);
print(`${passed} passed, ${failures.length} failed`);
if (failures.length)
    system.exit(1);
