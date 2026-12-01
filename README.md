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
  setup and it has no place of its own there yet. A window you moved
  away from its pin stays where you put it, until you ask: a shortcut or
  the menu puts the windows back on their pins.
- **Remember closed windows** (per app, off by default). For the apps you
  switch it on for, a window that closes leaves its places behind, and
  the next window of that app opens there.

It does not fight other extensions or the user: a window is placed once
when it opens, once per switch of setup and when you ask to put windows
on their pins, checked once it has settled (and placed again once if it
did not stay there; after a monitor change or on request also when it
was in place already), and never corrected after that. A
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
  setup moves that pin. When another pin of this setup is at the same
  place, the window is pinned anyway (two windows may share a place on
  purpose), and an OSD says so, as for Super+Ctrl+P below.
- **Put windows on their pins** puts every open window that has a pin in
  this setup on it (see "Putting windows on their pins" below). Windows
  without a pin here are not touched.
- The pins of the current setup, and under **Pins in other setups** those
  of the other setups. Each has a remove button and an **Exact title**
  switch (off by default): with it on, the pin only takes a window whose
  title is exactly the pin's title, never another window of the app.
- **Remember closed windows**: a switch per app, for apps with open
  windows and apps already switched on.

Shortcuts:

- **Super+Ctrl+P** pins the focused window here, like the menu item, and
  briefly shows "Pinned", "Pin moved" or "Can't pin this window". When
  another pin of this setup is at the same place, it adds which: "Pinned ·
  same place as the Clockify pin" (the other pin's app, or its title when
  it is a pin of the same app), or "Pin moved · same place as 2 other
  pins". The same place is the same monitor and workspace (a pin on all
  workspaces shares any), and the same frame within 2 px, as the window
  gets it there: two maximized windows share their place, windows that
  overlap or sit on the two halves of a monitor do not. The window's own
  pin does not count.
- **Super+Ctrl+Alt+P** puts every window that has a pin in this setup on
  it, like the menu item, and shows "Put 3 windows on their pins" (the
  number of windows) or "No pinned windows here".
- **Super+Ctrl+Shift+P** puts the focused window on its pin, and shows
  "Put on its pin" or "No pin for this window".

While the monitors are changing, the shortcuts do nothing and show
"Monitors are changing": windows are where GNOME moved them for the
moment, and are put back once the layout has settled anyway.

### Putting windows on their pins

Which pin a window goes to: the pin it holds in this setup (the one it
was pinned with, or put on before). A window that holds none takes a
free pin the way a new window does (see below: same title first, then
the most similar title, never a pin another open window holds, and pins
with **Exact title** on only by their exact title). Windows that hold a
pin keep it first, so two windows never get the same pin. New windows
still waiting for their title to settle are left to be placed as new
windows, except the focused one with Super+Ctrl+Shift+P: it goes to its
pin at once.

Each window put on its pin, also one that is there already, is checked
the same way as after a monitor change (see below), and its place is
remembered once it is found on its pin.

Two alike windows of one app that hold no pin, two Gmail windows say,
may get each other's pin, as when they open.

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

After a monitor change, where a window is counts only once it has
settled: the windows of steps 1 and 2 once they are checked on their
spot (see below), the others once they have been on the workspace that
is shown without moving for a second. GNOME moves windows off monitors
that went away, but a Wayland app draws its window at the new place
only later, on a hidden workspace often only once that workspace is
shown, and until then GNOME reports where the window was before. Where
a window that has not settled is, is never remembered: not when it
moves, not when the monitors change again, and not when it closes. Nor
is a maximized window whose frame does not fill its work area in the
direction it is maximized in. One case still slips through: a window on
the shown workspace that window-pins left alone, whose app does not
draw it again after GNOME moved it. GNOME offers extensions no way to
see that such a move still waits for the app, so after a quiet second
it is remembered where GNOME reports it.

A window tiled to half of a monitor (Super+Left/Right, or dragged to
the edge) comes back on that half, maximized vertically, at the full
height of the work area whatever height was saved with it. GNOME offers
extensions no way to put a window in its edge-tile mode, so it is not
edge-tiled in GNOME's sense: it looks the same, and Super+Left/Right
tile it again. A pin made on a tiled window keeps that half too. Apps
often resize a window on a workspace you are not looking at only once
that workspace is shown; such a window is maximized vertically then.

A window always comes back inside the work area of its monitor: GNOME
does not put a window above the top bar or make it bigger than the work
area, so a place partly outside it could never be reached. Such places
get saved when GNOME reports where a window was before a monitor change
while its app has not drawn it at its new place yet. The window goes to
the nearest place inside the work area, no bigger than it, and once it
is found there, that place is remembered instead. A window you dragged
partly off the screen comes back fully on it too.

Every window window-pins moves (here, when a new window opens, or when
you put windows on their pins), and every window of steps 1 and 2 or put
on its pin that was on its spot already, is checked
once it is on the workspace that is shown and has not moved for a
second. Some apps move or resize their windows again on their own,
after a monitor change some only once the window's workspace is shown,
and tiling extensions that restart on resume move windows too. If the
window is not on its spot then, it is placed there once more; if it
still does not stay, it is left where it is. Until it is found on its
spot, where it is is not remembered: a window closed before then leaves
the spot it was sent to.

A Wayland app moves and resizes its window only when it draws it again,
which some apps do many seconds later, or only once the window's
workspace is shown. Until the window has moved after window-pins moved
it (or is on its spot), the check waits for the app, as long as it
takes: the window is not placed again, not given up on, and not
remembered where it is. A window to be maximized in one direction is
maximized once it has arrived. The wait ends when the app draws the
window, you grab it, the monitors change or it closes; a window whose
app never draws it again stays where it is, and the spot it was sent to
stays remembered. Only the first move waits like this: once the app has
answered it, the app is known to respond, so a window placed once more
is checked after a quiet second like any other, and left where it is if
it does not stay.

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
window tracking: the panel menu and the shortcuts are removed while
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
shortcuts are the keys `pin-window`, `put-windows-on-pins` and
`put-window-on-pin` in the same schema; to rebind one, for example:

```sh
gsettings --schemadir ~/.local/share/gnome-shell/extensions/window-pins@robindavidss0n.github.io/schemas \
    set org.gnome.shell.extensions.window-pins put-window-on-pin "['<Super><Control><Shift>o']"
```

## Development

- `make test` runs the tests of the decision logic (setup keys, matching
  windows to pins and closed windows, pins at the same place, OSD texts,
  rect conversion, settle timing, checking placed windows, state
  pruning), which has no GNOME Shell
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
