# window-pins

GNOME Shell extension that puts windows back where they were when you
switch between monitor setups, and pins app windows to fixed places per
setup.

- **Monitor setups.** Docking, undocking, plugging in the office or home
  monitors: each set of monitors is a *setup*. When you come back to a
  setup, every open window that has been there before goes back to where
  you last had it in that setup: same monitor, workspace, position, size,
  maximized or fullscreen.
- **Monitors are recognised by what they are, not where they are
  plugged in.** A monitor is identified by the vendor, product and serial
  number in its EDID, never by its connector name (`DP-1`, `HDMI-1`, ...),
  which changes with the dock and the port.
- **Open windows are followed as the windows they are**, not guessed by
  title, so two windows of the same app never swap places.
- **Pins.** "Pin this window here" remembers an app window's place in the
  current setup. A new window of that app opening in that setup goes to
  the pin, and so does the pinned window when you switch back to the
  setup.
- **Remember closed windows** (per app, off by default). For the apps you
  switch it on for, a window that closes leaves its places behind, and
  the next window of that app opens there.

It does not fight other extensions or the user: a window is placed once
when it opens and once per switch of setup, checked once it has settled
(and placed again once if it did not stay there; after a monitor change
also when it was in place already), and never corrected after that. A
move by a shortcut or another extension in the second or two before
that check is undone once; a mouse drag is not. Tiling and centering
extensions keep working as before.

Requires GNOME Shell 50.

## Install

From a clone of this repository:

```sh
make install
```

Or from a release zip, or one built with `make zip`:

```sh
gnome-extensions install --force window-pins@robindavidss0n.github.io.shell-extension.zip
```

The first time, log out and back in (on Wayland GNOME Shell only loads
new extensions at login), and enable it:

```sh
gnome-extensions enable window-pins@robindavidss0n.github.io
```

## Update

```sh
git pull
make install        # or: make reload, the same thing
```

This installs the new code and reloads it in the running session, no
logout needed: it turns the extension off and on, waits until the new
version reports that it runs, and says so. Pins, setups and where open
windows are all carry over.

How it works: GNOME Shell caches the extension's JavaScript modules for
the whole session, so turning an extension off and on normally runs the
old code again. window-pins is split into a small loader (`extension.js`)
and the actual code. Each install puts the code in a new directory,
`versions/<id>/` (the git commit, `-dirty` for uncommitted changes, and
the time), and writes its id to the file `current`. The loader imports
`versions/<id>/main.js` on every enable, so a new version runs entirely
from new files. The three newest versions are kept. The code of earlier
versions stays in memory until you log out, which costs a little memory.

If the new version fails to load, the loader logs `cannot load version
<id>: ...` and runs the previous version (`previous`) instead, and
`make install` reports both lines.

What still needs a logout:

- The first install.
- A change to the loader (`extension.js`) or `metadata.json`: the shell
  keeps the ones it read at login. `make install` notices and says "log
  out and back in once" instead of reloading.

A change to the settings schema takes effect with the reload: new keys
are there at once.

## Using it

The pin icon in the top bar opens the menu:

- **Setup**: the name of the current monitor setup. New setups get a name
  like "Laptop only" or "3 monitors"; type another name and press Enter to
  rename it. An empty name gives back the default.
- **Pin this window here** pins the focused window at its current place,
  for the current setup. Pinning a window that already has a pin in this
  setup moves that pin.
- The pins of the current setup, and under **Pins in other setups** those
  of the other setups. Each has a remove button and an **Exact title**
  switch (off by default): with it on, the pin only takes a window whose
  title is exactly the pin's title, never another window of the app.
- **Remember closed windows**: a switch per app, for apps with open
  windows and apps already switched on.

The shortcut **Super+Ctrl+P** pins the focused window here, like the menu
item, and briefly shows "Pinned", "Pin moved" or "Can't pin this window".

### How windows are placed

When the monitors change (dock, undock, hotplug, resume), window-pins
stops recording, waits until the layout has been quiet for 1.5 s, works
out the new setup, and then:

1. Every open window that has been in this setup before goes back to
   where it was last in it.
2. Other windows that match a pin of this setup go to their pin.
3. All other windows stay where GNOME put them.

Moves GNOME makes while the monitors change are not taken as yours; what
is remembered is where windows were just before the change. Which
window was on top of which is remembered too: after the windows are put
back, they are raised in that order, so overlapping windows end up
stacked as before. The focus does not change.

A window tiled to half of a monitor (Super+Left/Right, or dragged to
the edge) comes back on that half, maximized vertically. GNOME offers
extensions no way to put a window in its edge-tile mode, so it is not
edge-tiled in GNOME's sense: it looks the same, and Super+Left/Right
tile it again. A pin made on a tiled window keeps that half too. Apps
often resize a window on a workspace you are not looking at only once
that workspace is shown; such a window is maximized vertically then.

Every window window-pins moves (here, or when a new window opens), and
every window of steps 1 and 2 that was on its spot already, is checked
once it is on the workspace that is shown and has not moved for a
second. Some apps move or resize their windows again on their own,
after a monitor change some only once the window's workspace is shown,
and tiling extensions that restart on resume move windows too. If the
window is not on its spot then, it is placed there once more; if it
still does not stay, it is left where it is. Until it is found on its
spot, where it is is not remembered: a window closed before then leaves
the spot it was sent to.

When a new window opens, window-pins waits until its title has settled
(1 s without a change, at most 3 s after it is shown, because browsers and
Electron apps change their title right after opening), so GNOME and other
extensions have placed it first. Then:

1. A pin of this app in this setup with the same title as the window wins.
2. Otherwise the window takes the pin of the app that no other open
   window holds and whose title is most like the window's: the one that
   shares the most words with it (the oldest pin on a tie). Apps keep
   fixed parts in their titles, like the vault or account and the app's
   name, around a part that changes, so a note from your work vault goes
   to the pin of the work vault's window. Pins with **Exact title** on
   are left out of this. Each pin holds at most one window.
3. Without a pin, if the app has "remember closed windows" on: the place
   of a closed window of the app with the same title in this setup,
   otherwise of the one with the most similar title in this setup (the
   most recently closed on a tie).
4. Otherwise it stays where it opened.

A window you start moving or resizing with the mouse before it is
placed, or before it was checked on its spot, is left where you put it.

Only normal app windows are placed: dialogs, windows that skip the
taskbar, popups and the desktop icons window are ignored.

### Lock screen

GNOME turns extensions off on the lock screen, and docking or undocking
often happens while the screen is locked. window-pins therefore keeps
running on the lock screen (session mode `unlock-dialog`), but only its
window tracking: the panel menu and the shortcut are removed while
locked.

## Files

Everything is kept in `~/.config/window-pins/state.json` (pins, setup
names, the per-app switches, closed-window places, and where open windows
are per setup). It is written atomically, at most every 2 seconds.
Closed-window places older than 60 days, and memory of windows that no
longer exist, are dropped.

## Debug logging

```sh
gsettings --schemadir ~/.local/share/gnome-shell/extensions/window-pins@robindavidss0n.github.io/schemas \
    set org.gnome.shell.extensions.window-pins debug true
journalctl --user -f -o cat | grep '\[window-pins\]'
```

It logs setup changes and which window was moved where and why. The
shortcut is the `pin-window` key in the same schema.

## Development

- `make test` runs the tests of the decision logic (setup keys, matching
  windows to pins and closed windows, rect conversion, settle timing,
  checking placed windows, state pruning), which has no GNOME Shell
  imports, with `gjs`.
- `make test-nested` runs an end-to-end check in a headless GNOME Shell
  on its own D-Bus session, with virtual monitors turned on and off and
  hotplugged, and test windows. It needs `gst-launch-1.0` with the
  PipeWire plugin, and leaves the running session and its settings alone.
- `make install` (or `make reload`) installs and reloads, see Update;
  `make zip` builds the zip.
- `src/` is the code that goes into `versions/<id>/`; `extension/` holds
  the loader, `metadata.json` and the settings schema. GObject classes
  get a GType name per version (`src/shell/gtype.js`): the same name
  cannot be registered twice in one session.

## License

MIT
