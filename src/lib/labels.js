// Texts shown to the user. No Shell imports: testable outside the shell.

/** Window titles in short texts (the OSD, the menu's pin item) are cut to
 * this many characters. */
export const SHORT_TITLE_MAX = 30;

/**
 * The text on one line, cut to `max` characters with an ellipsis.
 *
 * @param {string|null} text
 * @param {number} max
 * @returns {string}
 */
export function shorten(text, max) {
    const t = (text ?? '').replace(/\s+/g, ' ').trim();
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * The OSD text after pinning a window.
 *
 * @param {object} args
 * @param {boolean} args.moved the window's existing pin was moved
 * @param {string} args.wmClass the pinned window's app
 * @param {Array<{wmClass: string, appName: string, title: string}>} args.samePlace
 *   the other pins of this setup at the same place (see pinsSharingPlace)
 * @returns {string}
 */
export function pinnedLabel({moved, wmClass, samePlace}) {
    const done = moved ? 'Pin moved' : 'Pinned';
    if (samePlace.length === 0)
        return done;
    if (samePlace.length > 1)
        return `${done} · same place as ${samePlace.length} other pins`;
    // A pin of another app is known by its app; pins of the same app are
    // told apart by their titles.
    const [other] = samePlace;
    const name = other.wmClass === wmClass && other.title
        ? `"${shorten(other.title, SHORT_TITLE_MAX)}"`
        : other.appName || other.wmClass;
    return `${done} · same place as the ${name} pin`;
}
