// Window Pins: puts windows back where they were for each monitor setup,
// and places pinned windows on their pins.
//
// This is one installed version of the code (see the loader,
// extension.js); the loader creates it with the Extension object and
// forwards enable and disable to it.

import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {pinnedLabel} from './lib/labels.js';
import {Engine} from './shell/engine.js';
import {Indicator} from './shell/indicator.js';
import {Logger} from './shell/log.js';
import {Store, defaultStatePath} from './shell/store.js';

/** The shortcuts, by their key in the settings schema. */
const SHORTCUTS = {
    'pin-window': ext => ext._pinFromShortcut(),
    'put-windows-on-pins': ext => ext._putWindowsOnPinsFromShortcut(),
    'put-window-on-pin': ext => ext._putWindowOnPinFromShortcut(),
};

const SETTLING_LABEL = 'Monitors are changing';

export default class WindowPins {
    /** @param {import('resource:///org/gnome/shell/extensions/extension.js').Extension} extension */
    constructor(extension) {
        this._extension = extension;
    }

    // The extension also runs on the lock screen (session mode
    // "unlock-dialog"): docking and undocking often happen while the
    // screen is locked, and GNOME would otherwise disable the extension
    // exactly then. On the lock screen only the window tracking runs; the
    // panel menu and the shortcuts exist only in the user session.
    enable() {
        this._settings = this._extension.getSettings();
        this._logger = new Logger(this._settings);
        this._engine = new Engine({
            store: new Store(defaultStatePath(), this._logger),
            logger: this._logger,
        });
        this._engine.enable();

        this._sessionId = Main.sessionMode.connect('updated', () => this._syncUi());
        this._syncUi();
    }

    disable() {
        Main.sessionMode.disconnect(this._sessionId);
        this._removeUi();
        this._engine.disable();
        this._engine = null;
        this._logger.destroy();
        this._logger = null;
        this._settings = null;
    }

    _syncUi() {
        if (Main.sessionMode.isLocked || Main.sessionMode.isGreeter)
            this._removeUi();
        else
            this._addUi();
    }

    _addUi() {
        if (this._indicator)
            return;
        this._indicator = new Indicator(this._engine, () => this._pinFromMenu());
        Main.panel.addToStatusArea(this._extension.uuid, this._indicator);
        for (const [name, run] of Object.entries(SHORTCUTS)) {
            Main.wm.addKeybinding(name, this._settings,
                Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
                () => run(this));
        }
    }

    _removeUi() {
        if (!this._indicator)
            return;
        for (const name of Object.keys(SHORTCUTS))
            Main.wm.removeKeybinding(name);
        this._indicator.destroy();
        this._indicator = null;
    }

    /** @returns {{win: Meta.Window|null, result: object|null}} */
    _pinFocused() {
        const win = this._engine.focusedWindow();
        const result = this._engine.pinWindow(win);
        if (!result)
            this._logger.debug('pin: no app window to pin, or the monitor layout is changing');
        return {win, result};
    }

    // The shortcuts give no other sign that they worked, so each shows an
    // OSD: on the monitor of the window it acted on, otherwise the current
    // one.
    _showOsd(monitor, label) {
        Main.osdWindowManager.showOne(monitor ?? global.display.get_current_monitor(),
            Gio.ThemedIcon.new('view-pin-symbolic'), label, null);
    }

    _showPinned(win, result) {
        this._showOsd(win.get_monitor(), pinnedLabel({
            moved: result.moved,
            wmClass: win.get_wm_class(),
            samePlace: result.samePlace,
        }));
    }

    _pinFromShortcut() {
        if (this._engine.settling) {
            this._showOsd(null, SETTLING_LABEL);
            return;
        }
        const {win, result} = this._pinFocused();
        if (result)
            this._showPinned(win, result);
        else
            this._showOsd(null, "Can't pin this window");
    }

    // The menu shows what it pins in the item itself; the OSD only warns
    // that another pin is at the same place.
    _pinFromMenu() {
        const {win, result} = this._pinFocused();
        if (result?.samePlace.length)
            this._showPinned(win, result);
    }

    _putWindowsOnPinsFromShortcut() {
        if (this._engine.settling) {
            this._showOsd(null, SETTLING_LABEL);
            return;
        }
        const count = this._engine.putWindowsOnPins();
        this._showOsd(null, count === 0 ? 'No pinned windows here'
            : count === 1 ? 'Put 1 window on its pin'
                : `Put ${count} windows on their pins`);
    }

    _putWindowOnPinFromShortcut() {
        if (this._engine.settling) {
            this._showOsd(null, SETTLING_LABEL);
            return;
        }
        const put = this._engine.putWindowOnPin(this._engine.focusedWindow());
        if (!put)
            this._logger.debug('put on its pin: no app window, or it has no pin in this setup');
        this._showOsd(put?.monitor ?? null, put ? 'Put on its pin' : 'No pin for this window');
    }
}
