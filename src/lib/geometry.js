// Rectangle maths. No Shell imports: testable outside the shell.
//
// Positions are kept relative to the work area of the monitor the window
// is on (the monitor minus panels and docks), together with the size of
// that work area when the position was taken.

/**
 * @typedef {{x: number, y: number, width: number, height: number}} Rect
 * @typedef {{x: number, y: number, width: number, height: number,
 *   areaWidth: number, areaHeight: number}} RelRect
 */

/**
 * @param {Rect} frame window frame in stage coordinates
 * @param {Rect} area work area of the window's monitor
 * @returns {RelRect}
 */
export function toRelative(frame, area) {
    return {
        x: frame.x - area.x,
        y: frame.y - area.y,
        width: frame.width,
        height: frame.height,
        areaWidth: area.width,
        areaHeight: area.height,
    };
}

/** Meta.MaximizeFlags: maximized horizontally, vertically, or both. */
export const MAXIMIZED_HORIZONTALLY = 1;
export const MAXIMIZED_VERTICALLY = 2;
export const MAXIMIZED_BOTH = 3;

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

/**
 * Turn a relative rect back into stage coordinates on a work area.
 *
 * When the work area has another size than when the rect was taken (other
 * resolution or scale, panel shown or hidden), the rect is scaled to the
 * new size. Either way it comes back inside the work area: its size no
 * bigger than the work area's, then its position moved in. GNOME does not
 * put a window above the top bar or make it bigger than the work area, so
 * a target outside it could never be reached and the window would never
 * be found on its spot. A spot saved outside its work area (a frame GNOME
 * reported before the app had drawn the window after a monitor change)
 * so heals: the window is found where it lands, and that is saved.
 *
 * A window maximized in one direction only spans the work area in that
 * direction, so there the work area counts, not the rect (GNOME's half
 * tiling is vertical maximize at half the width). A fully maximized
 * window's rect is its normal size, for when it is unmaximized.
 *
 * @param {RelRect} rel
 * @param {Rect} area
 * @param {number} [maximized] Meta.MaximizeFlags of the spot
 * @returns {Rect}
 */
export function toAbsolute(rel, area, maximized = 0) {
    let {x, y, width, height} = rel;
    if (rel.areaWidth > 0 && rel.areaWidth !== area.width) {
        const f = area.width / rel.areaWidth;
        x = Math.round(x * f);
        width = Math.round(width * f);
    }
    if (rel.areaHeight > 0 && rel.areaHeight !== area.height) {
        const f = area.height / rel.areaHeight;
        y = Math.round(y * f);
        height = Math.round(height * f);
    }
    width = clamp(width, 1, area.width);
    height = clamp(height, 1, area.height);
    x = clamp(x, 0, area.width - width);
    y = clamp(y, 0, area.height - height);
    const rect = {x: area.x + x, y: area.y + y, width, height};
    if (maximized === MAXIMIZED_VERTICALLY) {
        rect.y = area.y;
        rect.height = area.height;
    } else if (maximized === MAXIMIZED_HORIZONTALLY) {
        rect.x = area.x;
        rect.width = area.width;
    }
    return rect;
}

/**
 * The frame a window takes up on a spot, in stage coordinates: the whole
 * work area when fully maximized, otherwise as toAbsolute. Not for
 * fullscreen spots, whose frame is the whole monitor.
 *
 * @param {{rect: RelRect, maximized: number}} spot
 * @param {Rect} area work area of the spot's monitor
 * @returns {Rect}
 */
export function spotFrame(spot, area) {
    if (spot.maximized === MAXIMIZED_BOTH)
        return {x: area.x, y: area.y, width: area.width, height: area.height};
    return toAbsolute(spot.rect, area, spot.maximized);
}

/**
 * Whether two rects are the same within a tolerance (Mutter and clients
 * round sizes, and some clients snap to their own size increments).
 *
 * @param {Rect} a
 * @param {Rect} b
 * @param {number} tolerance pixels
 * @returns {boolean}
 */
export function sameRect(a, b, tolerance = 2) {
    return Math.abs(a.x - b.x) <= tolerance &&
        Math.abs(a.y - b.y) <= tolerance &&
        Math.abs(a.width - b.width) <= tolerance &&
        Math.abs(a.height - b.height) <= tolerance;
}

/** How far a frame that has arrived may be off: its position, and its
 * size (terminals and some editors round their size to whole character
 * cells). */
const POSITION_TOLERANCE = 2;
const SIZE_TOLERANCE = 16;

/**
 * Whether a window's frame has arrived at a requested rect: the position
 * within 2 px, the size within 16 px (terminals and some editors round
 * their size to whole character cells).
 *
 * @param {Rect} frame
 * @param {Rect} target
 * @returns {boolean}
 */
export function landedAt(frame, target) {
    return Math.abs(frame.x - target.x) <= POSITION_TOLERANCE &&
        Math.abs(frame.y - target.y) <= POSITION_TOLERANCE &&
        Math.abs(frame.width - target.width) <= SIZE_TOLERANCE &&
        Math.abs(frame.height - target.height) <= SIZE_TOLERANCE;
}

/**
 * Whether a window's frame fills its work area in the directions it is
 * maximized in, within landedAt's tolerance. Right after a monitor change
 * Mutter can report a window maximized on its new monitor while its frame
 * is still the one its app drew on the old one: such a frame does not
 * fill the work area.
 *
 * @param {Rect} frame
 * @param {number} maximized Meta.MaximizeFlags
 * @param {Rect} area work area of the window's monitor
 * @returns {boolean}
 */
export function fitsMaximized(frame, maximized, area) {
    const fills = (position, size, areaPosition, areaSize) =>
        Math.abs(position - areaPosition) <= POSITION_TOLERANCE &&
        Math.abs(size - areaSize) <= SIZE_TOLERANCE;
    if ((maximized & MAXIMIZED_VERTICALLY) && !fills(frame.y, frame.height, area.y, area.height))
        return false;
    if ((maximized & MAXIMIZED_HORIZONTALLY) && !fills(frame.x, frame.width, area.x, area.width))
        return false;
    return true;
}

/**
 * Whether a window is at the spot it was placed on: on the spot's monitor,
 * fullscreen and maximized as the spot is, and, unless it is fullscreen or
 * maximized in both directions (then the frame is the whole monitor or
 * work area), with its frame at the target rect. A window maximized in one
 * direction spans the work area that way, so only the other direction of
 * its frame is compared: x and width of a half-tiled window.
 *
 * By default the frame only has to have arrived at the target
 * (landedAt), as when a placement is checked; with `exact`, it has to be
 * the same rect (sameRect), as when deciding whether a window needs to be
 * moved at all.
 *
 * @param {{monitor: number, frame: Rect, maximized: number, fullscreen: boolean}} actual
 *   the window: monitor index, frame in stage coordinates, maximize flags
 * @param {{monitor: number, target: Rect, maximized: number, fullscreen: boolean}} wanted
 *   the spot: monitor index, rect in stage coordinates (see toAbsolute),
 *   maximize flags
 * @param {{exact?: boolean}} [options]
 * @returns {boolean}
 */
export function atSpot(actual, wanted, {exact = false} = {}) {
    if (actual.monitor !== wanted.monitor ||
        actual.fullscreen !== wanted.fullscreen ||
        actual.maximized !== wanted.maximized)
        return false;
    if (wanted.fullscreen || wanted.maximized === MAXIMIZED_BOTH)
        return true;
    // Field by field: a Mutter rectangle has no own properties to spread.
    const {x, y, width, height} = actual.frame;
    const frame = {x, y, width, height};
    if (wanted.maximized === MAXIMIZED_VERTICALLY) {
        frame.y = wanted.target.y;
        frame.height = wanted.target.height;
    } else if (wanted.maximized === MAXIMIZED_HORIZONTALLY) {
        frame.x = wanted.target.x;
        frame.width = wanted.target.width;
    }
    return exact ? sameRect(frame, wanted.target) : landedAt(frame, wanted.target);
}
