#!/bin/bash
# End-to-end check in a headless nested GNOME Shell (see session.sh).
#
#   tests/nested/e2e.sh [WORKDIR]
#
# Two virtual monitors from the command line, A (1920x1080, primary) and
# B (1280x1024, right of A); B is turned off and on to switch between the
# setups "A" and "A+B" the way undocking and docking does. A third monitor
# with its own serial is hotplugged through the ScreenCast API.
set -uo pipefail

here=$(dirname "$(readlink -f "$0")")
work=${1:-$(mktemp -d)}
rm -rf "$work"
mkdir -p "$work"

start_session() {
    rm -f "$work/bus"
    WP_SECOND_MONITOR=1280x1024 "$here/session.sh" "$work" &
    session=$!
}

pids=()
# The shell goes first, like at logout or a crash: windows still open then
# are never seen closing.
stop_session() {
    pkill -P "$session" 2> /dev/null
    kill "$session" 2> /dev/null
    sleep 1
    for p in "${pids[@]}"; do kill "$p" 2> /dev/null; done
    pids=()
    wait 2> /dev/null
}
trap stop_session EXIT

start_session
# shellcheck source=lib.sh
source "$here/lib.sh" "$work"

wp_wait_shell || exit 1

fails=0
step() { echo "== $*"; }

# expect_win TITLE MONITOR X Y [W H]: window frame within 2 px.
expect_win() {
    local result
    result=$(wins | python3 -I -c '
import json, sys
title, mon, x, y = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
size = [int(v) for v in sys.argv[5:7]]
raw = sys.stdin.read().strip()
data = json.loads(raw)
if isinstance(data, str):
    data = json.loads(data)
w = next((w for w in data if w[2] == title), None)
if w is None:
    print("missing")
    sys.exit()
ok = w[3] == mon and abs(w[5] - x) <= 2 and abs(w[6] - y) <= 2
if size:
    ok = ok and abs(w[7] - size[0]) <= 2 and abs(w[8] - size[1]) <= 2
print("ok" if ok else f"got monitor {w[3]} at {w[5]},{w[6]} {w[7]}x{w[8]}")
' "$@")
    if [[ $result == ok ]]; then
        echo "   ok: \"$1\" on monitor $2 at $3,$4${5:+ ${5}x$6}"
    else
        echo "   FAIL: \"$1\" expected monitor $2 at $3,$4${5:+ ${5}x$6}, $result"
        fails=$((fails + 1))
    fi
}

expect_eq() {
    if [[ $2 == "$3" ]]; then
        echo "   ok: $1"
    else
        echo "   FAIL: $1: expected $3, got $2"
        fails=$((fails + 1))
    fi
}

settle() { sleep "${1:-3}"; }
move() { with_win "$1" "w.move_resize_frame(true, $2, $3, $4, $5); return 'ok'" > /dev/null; }
close_win() { with_win "$1" "w.delete(global.get_current_time()); return 'ok'" > /dev/null; }
pin() {
    with_win "$1" "w.activate(global.get_current_time()); return 'ok'" > /dev/null
    sleep 0.3
    ev "$ENGINE.pinWindow($ENGINE.focusedWindow())?.pin.title ?? 'none'"
}
# Pin a window without going through focus (activating a window on
# another workspace switches workspaces first).
pin_window() { with_win "$1" "return $ENGINE.pinWindow(w)?.pin.title ?? 'none'"; }
EXT="Main.extensionManager.lookup('$WP_UUID').stateObj._impl"
# Text of the OSD shown on a monitor, or "hidden".
osd_text() {
    ev "(() => { const o = Main.osdWindowManager._osdWindows[$1]; return o.visible ? o._label.text : 'hidden'; })()"
}
# Text of the OSD on the monitor shown when no window is involved.
current_osd() { osd_text "$(ev 'global.display.get_current_monitor()')"; }
setup_name() { ev "$ENGINE.currentSetup.name"; }
focus() { with_win "$1" "w.activate(global.get_current_time()); return 'ok'" > /dev/null; sleep 0.5; }

step "open two windows of one app; nothing is pinned, so they stay where GNOME put them"
pids+=("$(open_app org.example.Alpha 'Alpha one' 'Alpha two@300=Alpha two')")
settle
expect_eq "setup" "$(setup_name)" '"2 monitors"'

step "the user moves both to monitor B and pins one"
move "Alpha one" 2100 200 400 300
move "Alpha two" 2500 400 500 350
sleep 1
expect_eq "pin made" "$(pin 'Alpha two')" '"Alpha two"'

step "undock: monitor B off; Mutter moves the windows to A, nothing is remembered for 'A only' yet"
gjs -m "$here/display.js" only Meta-0 > /dev/null
settle
expect_eq "setup" "$(setup_name)" '"1 monitor"'
move "Alpha one" 100 500 400 300
sleep 1

step "dock again: both windows go back to their places on B"
gjs -m "$here/display.js" all > /dev/null
settle
expect_win "Alpha one" 1 2100 200 400 300
expect_win "Alpha two" 1 2500 400 500 350

step "undock again: the window moved in 'A only' goes back there"
gjs -m "$here/display.js" only Meta-0 > /dev/null
settle
expect_win "Alpha one" 0 100 500 400 300

step "dock again; close the pinned window and open a new one whose title becomes the pin's title"
gjs -m "$here/display.js" all > /dev/null
settle
close_win "Alpha two"
sleep 1
pids+=("$(open_app org.example.Alpha 'Loading@400=Alpha two')")
settle
expect_win "Alpha two" 1 2500 400 500 350

step "another window of the app: the only pin is held, so it is left alone"
pids+=("$(open_app org.example.Alpha 'Alpha three')")
settle
expect_eq "Alpha three has no pin" \
    "$(with_win 'Alpha three' "return JSON.stringify($ENGINE._state.openWindows[String(w.get_stable_sequence())].pins)")" '"{}"'

step "first-free-pin fallback: a window with another title takes the app's pin"
pids+=("$(open_app org.example.Beta 'Beta x')")
settle
move "Beta x" 300 300 600 400
with_win "Beta x" "w.change_workspace_by_index(1, false); return 'ok'" > /dev/null
sleep 1
expect_eq "pin made" "$(pin_window 'Beta x')" '"Beta x"'
close_win "Beta x"
sleep 1
pids+=("$(open_app org.example.Beta 'Beta y')")
settle
expect_win "Beta y" 0 300 300 600 400
expect_eq "Beta y on the pin's workspace" "$(with_win 'Beta y' 'return String(w.get_workspace().index())')" '"1"'

step "a maximized window on B comes back maximized on B"
with_win "Alpha three" "w.move_frame(true, 2000, 300); w.maximize(); return 'ok'" > /dev/null
sleep 1
gjs -m "$here/display.js" only Meta-0 > /dev/null
settle
expect_eq "Alpha three moved to A" "$(with_win 'Alpha three' 'return String(w.get_monitor())')" '"0"'
gjs -m "$here/display.js" all > /dev/null
settle
expect_eq "Alpha three maximized on B" \
    "$(with_win 'Alpha three' 'return w.get_monitor() + " " + w.get_maximize_flags()')" '"1 3"'
with_win "Alpha three" "w.unmaximize(); return 'ok'" > /dev/null
sleep 1
expect_eq "Alpha three unmaximizes on B" "$(with_win 'Alpha three' 'return String(w.get_monitor())')" '"1"'

step "a window edge-tiled to the left half of B (Super+Left) comes back on that half"
pids+=("$(open_app org.example.Tile 'Tile left')")
settle
move "Tile left" 2300 300 500 400
with_win "Tile left" "w.activate(global.get_current_time()); return 'ok'" > /dev/null
sleep 0.5
super_key Left
sleep 1.5
frame_flags() { with_win "$1" 'const r = w.get_frame_rect(); return [w.get_monitor(), r.x, r.y, r.width, r.height, w.get_maximize_flags()].join(" ")'; }
tiled=$(frame_flags "Tile left")
expect_eq "tiled to the left half of B, maximized vertically" "$tiled" '"1 1920 0 640 1024 2"'
gjs -m "$here/display.js" only Meta-0 > /dev/null
settle
gjs -m "$here/display.js" all > /dev/null
settle
expect_eq "back on the left half of B" "$(frame_flags 'Tile left')" "$tiled"

# Monitor A, the primary: windows on B are on all workspaces. Apps may
# resize a window on a hidden workspace only once it is shown, so the
# wait to maximize it must not time out before that. The test client
# resizes while hidden, so it is stopped while its workspace is hidden.
step "a window tiled on A goes back to its half on a hidden workspace, maximized once that is shown"
show_workspace() { ev "global.workspace_manager.get_workspace_by_index($1).activate(global.get_current_time())" > /dev/null; }
hidden_pid=$(open_app org.example.Hidden 'Tile hidden')
pids+=("$hidden_pid")
settle
move "Tile hidden" 300 300 500 400
with_win "Tile hidden" "w.activate(global.get_current_time()); return 'ok'" > /dev/null
sleep 0.5
super_key Left
sleep 1.5
with_win "Tile hidden" "w.change_workspace_by_index(1, false); return 'ok'" > /dev/null
sleep 1
hidden_tiled=$(frame_flags "Tile hidden")
expect_eq "tiled to the left half of A, maximized vertically" "${hidden_tiled:0:3}${hidden_tiled: -2}" '"0 2"'
gjs -m "$here/display.js" only Meta-0 > /dev/null
settle
# Elsewhere in 'A only', on the shown workspace.
with_win "Tile hidden" "w.change_workspace_by_index(0, false); w.unmaximize(); return 'ok'" > /dev/null
sleep 0.5
move "Tile hidden" 300 300 500 400
sleep 1
expect_eq "untiled in 'A only'" "$(frame_flags 'Tile hidden')" '"0 300 300 500 400 0"'
log_mark=$(wc -l < "$work/shell.log")
kill -STOP "$hidden_pid"
# The restore moves it back to its half and to workspace 1, which is
# hidden. It stays hidden longer than the 2 s a shown window gets.
gjs -m "$here/display.js" all > /dev/null
settle 5
restore_log=$(tail -n +"$((log_mark + 1))" "$work/shell.log")
grep -a -q '"Tile hidden" is on a hidden workspace' <<< "$restore_log" &&
    echo "   ok: the wait is held back for the hidden workspace" ||
    { echo "   FAIL: no held-back wait logged"; fails=$((fails + 1)); }
grep -a -q -E '"Tile hidden" (moved off its spot|did not stay)' <<< "$restore_log" &&
    { echo "   FAIL: the wait timed out while its workspace was hidden"; fails=$((fails + 1)); } ||
    echo "   ok: no timeout while its workspace was hidden"
show_workspace 1
kill -CONT "$hidden_pid"
sleep 2.5
expect_eq "on its half once workspace 1 is shown" "$(frame_flags 'Tile hidden')" "$hidden_tiled"
show_workspace 0
close_win "Tile hidden"
sleep 1

# The restore moves a window back to its spot on hidden workspace 1, and
# then the window is pushed off that spot from outside, like Wayland
# clients that resize their window when the setup changes. It must not be
# recorded there, and it is placed again once its workspace is shown.
step "a window pushed off its spot after the restore is placed again; that spot stays remembered"
pids+=("$(open_app org.example.Drift 'Drift one')")
settle
move "Drift one" 200 200 500 400
with_win "Drift one" "w.change_workspace_by_index(1, false); return 'ok'" > /dev/null
sleep 1
saved_rect() {
    with_win "$1" "return JSON.stringify($ENGINE._state.openWindows[String(w.get_stable_sequence())]
        .spots[$ENGINE.currentSetup.key]?.rect)"
}
drift_rect=$(saved_rect "Drift one")
drift_frame=$(frame_flags "Drift one")
gjs -m "$here/display.js" only Meta-0 > /dev/null
settle
# Elsewhere in 'A only', on the same hidden workspace.
move "Drift one" 600 300 500 400
sleep 1
log_mark=$(wc -l < "$work/shell.log")
gjs -m "$here/display.js" all > /dev/null
for _ in $(seq 50); do
    [[ $(frame_flags "Drift one") == "$drift_frame" ]] && break
    sleep 0.1
done
expect_eq "moved back to its spot by the restore" "$(frame_flags 'Drift one')" "$drift_frame"
move "Drift one" 900 500 600 450
sleep 2
expect_eq "where it was pushed is not recorded" "$(saved_rect 'Drift one')" "$drift_rect"
show_workspace 1
sleep 3
expect_eq "back on its spot once workspace 1 is shown" "$(frame_flags 'Drift one')" "$drift_frame"
expect_eq "its spot is still the one remembered" "$(saved_rect 'Drift one')" "$drift_rect"
tail -n +"$((log_mark + 1))" "$work/shell.log" | grep -a -q '"Drift one" is on its spot after placing it again' &&
    echo "   ok: placed again" || { echo "   FAIL: not placed again"; fails=$((fails + 1)); }
show_workspace 0
close_win "Drift one"
sleep 1

# Windows on A stay where they are when B goes off and on, so the restore
# finds them on their spots. They are moved from outside afterwards: one on
# the shown workspace right after the restore (like tiling extensions that
# are restarted on resume), one on hidden workspace 1 right after that
# workspace is shown (like Chrome app windows). Neither move may be
# recorded; both windows are placed back once.
step "windows already on their spot after a monitor change are checked too, and placed back when moved"
pids+=("$(open_app org.example.Steady 'Steady shown' 'Steady hidden')")
settle
move "Steady shown" 700 300 500 400
move "Steady hidden" 200 200 500 400
with_win "Steady hidden" "w.change_workspace_by_index(1, false); return 'ok'" > /dev/null
sleep 1
steady_shown_rect=$(saved_rect "Steady shown")
steady_shown_frame=$(frame_flags "Steady shown")
steady_hidden_rect=$(saved_rect "Steady hidden")
steady_hidden_frame=$(frame_flags "Steady hidden")
gjs -m "$here/display.js" only Meta-0 > /dev/null
settle
log_mark=$(wc -l < "$work/shell.log")
gjs -m "$here/display.js" all > /dev/null
for _ in $(seq 50); do
    tail -n +"$((log_mark + 1))" "$work/shell.log" |
        grep -a -q 'already-there: org.example.Steady "Steady shown"' && break
    sleep 0.1
done
move "Steady shown" 1000 500 500 400
sleep 3
restore_log=$(tail -n +"$((log_mark + 1))" "$work/shell.log")
grep -a -q 'already-there: org.example.Steady "Steady hidden"' <<< "$restore_log" &&
    echo "   ok: the hidden window was already on its spot" ||
    { echo "   FAIL: the hidden window was not found on its spot"; fails=$((fails + 1)); }
expect_eq "the shown window is back on its spot" "$(frame_flags 'Steady shown')" "$steady_shown_frame"
expect_eq "where the shown window was moved is not recorded" "$(saved_rect 'Steady shown')" "$steady_shown_rect"
grep -a -q '"Steady hidden" is on a hidden workspace' <<< "$restore_log" &&
    echo "   ok: the check of the hidden window waits for its workspace" ||
    { echo "   FAIL: no held-back check logged for the hidden window"; fails=$((fails + 1)); }
show_workspace 1
move "Steady hidden" 900 500 600 450
sleep 3
expect_eq "the hidden window is back on its spot once shown" "$(frame_flags 'Steady hidden')" "$steady_hidden_frame"
expect_eq "where the hidden window was moved is not recorded" "$(saved_rect 'Steady hidden')" "$steady_hidden_rect"
restore_log=$(tail -n +"$((log_mark + 1))" "$work/shell.log")
for title in "Steady shown" "Steady hidden"; do
    expect_eq "\"$title\" placed again once" \
        "$(grep -a -c "\"$title\" moved off its spot" <<< "$restore_log")" 1
    grep -a -q "\"$title\" is on its spot after placing it again" <<< "$restore_log" &&
        echo "   ok: \"$title\" confirmed on its spot" ||
        { echo "   FAIL: \"$title\" not confirmed on its spot"; fails=$((fails + 1)); }
done
show_workspace 0
close_win "Steady shown"
close_win "Steady hidden"
sleep 1

# The saved spot of a window in a setup, read back.
saved_spot() {
    with_win "$1" "const s = $ENGINE._state.openWindows[String(w.get_stable_sequence())].spots[${2:-$ENGINE.currentSetup.key}];
        return s ? JSON.stringify([s.rect.x, s.rect.y, s.rect.width, s.rect.height, s.maximized]) : 'none'"
}
# Whether the window's saved spot in this setup is where the window is.
saved_where_it_is() {
    with_win "$1" "const s = $ENGINE._state.openWindows[String(w.get_stable_sequence())].spots[$ENGINE.currentSetup.key];
        if (!s) return 'no spot';
        const a = global.workspace_manager.get_active_workspace().get_work_area_for_monitor(w.get_monitor());
        const r = w.get_frame_rect();
        const saved = [s.rect.x + a.x, s.rect.y + a.y, s.rect.width, s.rect.height, s.maximized].join(' ');
        const now = [r.x, r.y, r.width, r.height, w.get_maximize_flags()].join(' ');
        return saved === now ? 'yes' : 'saved ' + saved + ', is at ' + now"
}
# Wait (at most 10 s) until a command prints the expected text.
wait_for() {
    local expected=$1
    shift
    for _ in $(seq 100); do
        [[ $("$@") == "$expected" ]] && return
        sleep 0.1
    done
}

# A Wayland app moves and resizes its window only when it draws it again.
# The app is stopped while monitor B comes back, so the restore's move to
# its half waits for it far longer than the check's second of quiet; B
# goes off and on again meanwhile.
step "a window whose app answers the move late lands on its half, maximized vertically, and is saved so"
paused_pid=$(open_app org.example.Paused 'Paused tile')
pids+=("$paused_pid")
settle
move "Paused tile" 2300 300 500 400
focus "Paused tile"
super_key Left
sleep 1.5
paused_tiled=$(frame_flags "Paused tile")
expect_eq "tiled to the left half of B" "$paused_tiled" '"1 1920 0 640 1024 2"'
gjs -m "$here/display.js" only Meta-0 > /dev/null
settle
with_win "Paused tile" "w.unmaximize(); return 'ok'" > /dev/null
sleep 0.5
move "Paused tile" 300 300 500 400
sleep 1
expect_eq "untiled in 'A only'" "$(frame_flags 'Paused tile')" '"0 300 300 500 400 0"'
log_mark=$(wc -l < "$work/shell.log")
kill -STOP "$paused_pid"
gjs -m "$here/display.js" all > /dev/null
settle 5
docked_key=$(ev "$ENGINE.currentSetup.key")
gjs -m "$here/display.js" only Meta-0 > /dev/null
settle
expect_eq "its spot in '2 monitors' is still its half" "$(saved_spot 'Paused tile' "$docked_key")" '"[0,0,640,1024,2]"'
gjs -m "$here/display.js" all > /dev/null
settle 5
kill -CONT "$paused_pid"
wait_for "$paused_tiled" frame_flags "Paused tile"
expect_eq "on its half, maximized vertically, once its app draws it" "$(frame_flags 'Paused tile')" "$paused_tiled"
wait_for '"[0,0,640,1024,2]"' saved_spot "Paused tile"
expect_eq "saved on its half, maximized vertically" "$(saved_spot 'Paused tile')" '"[0,0,640,1024,2]"'
paused_log=$(tail -n +"$((log_mark + 1))" "$work/shell.log")
grep -a -q '"Paused tile" never moved to its spot' <<< "$paused_log" &&
    echo "   ok: logged that it never moved before B went off again" ||
    { echo "   FAIL: no 'never moved' line"; fails=$((fails + 1)); }
grep -a -q -E '"Paused tile" (moved off its spot|did not stay)' <<< "$paused_log" &&
    { echo "   FAIL: placed again or given up while its app was stopped"; fails=$((fails + 1)); } ||
    echo "   ok: not placed again or given up while its app was stopped"
close_win "Paused tile"
sleep 1

# Monitor A goes away with a tiled window on its hidden workspace 1, its
# app stopped: GNOME moves the window to B, but reports the frame its app
# drew on A until the app draws it again.
step "a window GNOME moves off a monitor that goes away is saved in the new setup once drawn there and shown"
lost_pid=$(open_app org.example.Lost 'Lost tile')
pids+=("$lost_pid")
settle
move "Lost tile" 300 300 500 400
focus "Lost tile"
super_key Left
sleep 1.5
with_win "Lost tile" "w.change_workspace_by_index(1, false); return 'ok'" > /dev/null
sleep 1
lost_tiled=$(frame_flags "Lost tile")
expect_eq "tiled to the left half of A, maximized vertically" "${lost_tiled:0:3}${lost_tiled: -2}" '"0 2"'
kill -STOP "$lost_pid"
gjs -m "$here/display.js" only Meta-1 > /dev/null
settle 4
expect_eq "setup" "$(setup_name)" '"1 monitor (2)"'
expect_eq "nothing saved for it in the new setup yet" "$(saved_spot 'Lost tile')" '"none"'
kill -CONT "$lost_pid"
show_workspace 1
wait_for '"yes"' saved_where_it_is "Lost tile"
expect_eq "saved where it is once drawn and shown" "$(saved_where_it_is 'Lost tile')" '"yes"'
show_workspace 0
gjs -m "$here/display.js" all > /dev/null
settle
close_win "Lost tile"
sleep 1

# Whether the log since log_mark says the window was not found on its spot
# at once: placed again, given up, or its move never answered.
not_on_its_spot() {
    tail -n +"$((log_mark + 1))" "$work/shell.log" |
        grep -a -q -E "\"$1\" (moved off its spot|did not stay|never moved)" &&
        { echo "   FAIL: not found on its spot at once"; fails=$((fails + 1)); } ||
        echo "   ok: found on its spot at once"
}

# Spots saved from a stale frame hold another monitor's y and height.
step "a half-tiled spot saved with a wrong height comes back on its half at the work area's height"
pids+=("$(open_app org.example.Stale 'Stale tile')")
settle
move "Stale tile" 2300 300 500 400
focus "Stale tile"
super_key Left
sleep 1.5
expect_eq "tiled to the left half of B" "$(frame_flags 'Stale tile')" '"1 1920 0 640 1024 2"'
docked_key=$(ev "$ENGINE.currentSetup.key")
gjs -m "$here/display.js" only Meta-0 > /dev/null
settle
with_win "Stale tile" "const s = $ENGINE._state.openWindows[String(w.get_stable_sequence())].spots[$docked_key];
    s.rect.y = 200; s.rect.height = 600; return 'ok'" > /dev/null
expect_eq "its spot in '2 monitors' made stale" "$(saved_spot 'Stale tile' "$docked_key")" '"[0,200,640,600,2]"'
with_win "Stale tile" "w.unmaximize(); return 'ok'" > /dev/null
sleep 0.5
move "Stale tile" 300 300 500 400
sleep 1
log_mark=$(wc -l < "$work/shell.log")
gjs -m "$here/display.js" all > /dev/null
settle
expect_eq "on its half at full height" "$(frame_flags 'Stale tile')" '"1 1920 0 640 1024 2"'
expect_eq "saved at full height" "$(saved_spot 'Stale tile')" '"[0,0,640,1024,2]"'
not_on_its_spot "Stale tile"
close_win "Stale tile"
sleep 1

# GNOME keeps a window inside the work area, so a spot saved outside it
# (from a frame GNOME reported before the app drew the window after a
# monitor change) cannot be reached. The window goes where GNOME keeps it,
# is found there, and that place is saved, so the spot heals.
step "a spot above and taller than its work area comes back inside it, and is saved where it lands"
pids+=("$(open_app org.example.Outside 'Outside spot')")
settle
move "Outside spot" 2300 300 500 400
sleep 1
docked_key=$(ev "$ENGINE.currentSetup.key")
wait_for '"[380,300,500,400,0]"' saved_spot "Outside spot"
expect_eq "saved on B" "$(saved_spot 'Outside spot')" '"[380,300,500,400,0]"'
gjs -m "$here/display.js" only Meta-0 > /dev/null
settle
with_win "Outside spot" "const s = $ENGINE._state.openWindows[String(w.get_stable_sequence())].spots[$docked_key];
    s.rect.y = -32; s.rect.height = 1100; return 'ok'" > /dev/null
expect_eq "its spot in '2 monitors' made unreachable" "$(saved_spot 'Outside spot' "$docked_key")" \
    '"[380,-32,500,1100,0]"'
move "Outside spot" 300 300 500 400
sleep 1
log_mark=$(wc -l < "$work/shell.log")
gjs -m "$here/display.js" all > /dev/null
settle
wait_for '"[380,0,500,1024,0]"' saved_spot "Outside spot"
expect_eq "inside B's work area" "$(frame_flags 'Outside spot')" '"1 2300 0 500 1024 0"'
expect_eq "saved where it is" "$(saved_spot 'Outside spot')" '"[380,0,500,1024,0]"'
not_on_its_spot "Outside spot"
close_win "Outside spot"
sleep 1

# Monitor A stays when B goes off and on, so the window is already where
# GNOME would keep it when its spot above the top bar is restored.
step "a window already where GNOME keeps a spot above the work area is found on it, and the spot is saved there"
pids+=("$(open_app org.example.Top 'Top spot')")
settle
move "Top spot" 300 32 500 400
sleep 1
docked_key=$(ev "$ENGINE.currentSetup.key")
wait_for '"[300,0,500,400,0]"' saved_spot "Top spot"
expect_eq "saved at the top of A's work area" "$(saved_spot 'Top spot')" '"[300,0,500,400,0]"'
gjs -m "$here/display.js" only Meta-0 > /dev/null
settle
with_win "Top spot" "const s = $ENGINE._state.openWindows[String(w.get_stable_sequence())].spots[$docked_key];
    s.rect.y = -32; return 'ok'" > /dev/null
expect_eq "its spot in '2 monitors' made unreachable" "$(saved_spot 'Top spot' "$docked_key")" \
    '"[300,-32,500,400,0]"'
log_mark=$(wc -l < "$work/shell.log")
gjs -m "$here/display.js" all > /dev/null
settle
wait_for '"[300,0,500,400,0]"' saved_spot "Top spot"
expect_eq "still at the top of A's work area" "$(frame_flags 'Top spot')" '"0 300 32 500 400 0"'
expect_eq "saved where it is" "$(saved_spot 'Top spot')" '"[300,0,500,400,0]"'
not_on_its_spot "Top spot"
close_win "Top spot"
sleep 1

# A window sent to a spot on hidden workspace 1 whose client is stopped
# never gets there (like a Wayland client that only follows once its
# workspace is shown). It is closed (its client killed) before it arrives.
step "a window closed before it reached its spot keeps that spot as its closed spot"
ev "$ENGINE.setRemember('org.example.Late', 'Late', true)" > /dev/null
pids+=("$(open_app org.example.Late 'Late one')")
settle
move "Late one" 300 250 450 300
with_win "Late one" "w.change_workspace_by_index(1, false); return 'ok'" > /dev/null
sleep 1
close_win "Late one"
sleep 1
closed_spot() {
    ev "JSON.stringify(($ENGINE._state.closed['org.example.Late'] ?? [])
        .filter(e => e.title === 'Late one' && e.setupKey === $ENGINE.currentSetup.key)
        .map(e => [e.monitor, e.workspace, e.rect]))"
}
late_spot=$(closed_spot)
expect_eq "closed spot remembered" "$([[ $late_spot == *x* ]] && echo yes)" yes
late_pid=$(open_app org.example.Late 'Late one')
pids+=("$late_pid")
for _ in $(seq 50); do
    [[ $(with_win 'Late one' "return String(w.get_compositor_private()?.visible ?? false)") == '"true"' ]] && break
    sleep 0.1
done
kill -STOP "$late_pid"
# Placed (1 s after it is shown) while its client cannot follow.
settle
echo "   (closed at: $(frame_flags 'Late one'), workspace $(with_win 'Late one' 'return String(w.get_workspace().index())'))"
kill -KILL "$late_pid"
sleep 1
expect_eq "closed spot is the one it was sent to" "$(closed_spot)" "$late_spot"

step "remember closed windows (switched on for Gamma only)"
ev "$ENGINE.setRemember('org.example.Gamma', 'Gamma', true)" > /dev/null
pids+=("$(open_app org.example.Gamma 'Gamma one')")
settle
move "Gamma one" 2000 600 450 300
sleep 1
close_win "Gamma one"
sleep 1
pids+=("$(open_app org.example.Gamma 'Gamma one')")
settle
expect_win "Gamma one" 1 2000 600 450 300
pids+=("$(open_app org.example.Gamma 'Gamma other')")
settle
expect_win "Gamma other" 1 2000 600 450 300
# Delta has the toggle off: a reopened window is not placed.
pids+=("$(open_app org.example.Delta 'Delta one')")
settle
move "Delta one" 2200 100 300 200
sleep 1
close_win "Delta one"
sleep 1
pids+=("$(open_app org.example.Delta 'Delta one')")
settle
expect_eq "Delta not placed on its closed spot" \
    "$(with_win 'Delta one' 'return String(w.get_monitor())')" '"0"'

step "hotplug a third monitor with its own serial, move a window there, unplug it"
vmon=$(add_monitor 1024 768)
pids+=("$vmon")
settle
expect_eq "setup" "$(setup_name)" '"3 monitors"'
expect_win "Alpha one" 1 2100 200 400 300
move "Alpha one" 3300 100 400 300
sleep 1
kill "$vmon"
settle
expect_eq "setup" "$(setup_name)" '"2 monitors"'
expect_win "Alpha one" 1 2100 200 400 300

step "extension turned off, monitor B off meanwhile, turned on: memory reloads by window sequence"
ev "Main.extensionManager.disableExtension('$WP_UUID')" > /dev/null
sleep 1
gjs -m "$here/display.js" only Meta-0 > /dev/null
settle
ev "Main.extensionManager.enableExtension('$WP_UUID')" > /dev/null
sleep 2
expect_win "Alpha one" 0 100 500 400 300
gjs -m "$here/display.js" all > /dev/null
settle
expect_win "Alpha one" 1 2100 200 400 300

step "lock screen: the extension keeps running, its panel menu and shortcut go away"
ev "Main.sessionMode.pushMode('unlock-dialog')" > /dev/null
sleep 1
expect_eq "state while locked" "$(ev "Main.extensionManager.lookup('$WP_UUID').state")" "1"
expect_eq "indicator while locked" "$(ev "String(Boolean(Main.panel.statusArea['$WP_UUID']))")" '"false"'
shortcuts_registered() {
    ev "['pin-window', 'put-windows-on-pins', 'put-window-on-pin']
        .map(name => Boolean(Main.wm._allowedKeybindings[name])).join(' ')"
}
expect_eq "shortcuts while locked" "$(shortcuts_registered)" '"false false false"'
gjs -m "$here/display.js" only Meta-0 > /dev/null
settle
expect_win "Alpha one" 0 100 500 400 300
gjs -m "$here/display.js" all > /dev/null
settle
ev "Main.sessionMode.popMode('unlock-dialog')" > /dev/null
sleep 1
expect_eq "indicator after unlock" "$(ev "String(Boolean(Main.panel.statusArea['$WP_UUID']))")" '"true"'
expect_eq "shortcuts after unlock" "$(shortcuts_registered)" '"true true true"'
expect_win "Alpha one" 1 2100 200 400 300

step "overlapping windows keep their stacking order across a monitor switch"
pids+=("$(open_app org.example.Stack 'Stack low' 'Stack high')")
settle
gjs -m "$here/display.js" only Meta-0 > /dev/null
settle
move "Stack low" 200 200 500 400
move "Stack high" 300 250 500 400
sleep 1
gjs -m "$here/display.js" all > /dev/null
settle
move "Stack low" 400 400 500 400
move "Stack high" 450 450 500 400
with_win "Stack low" "w.raise(); return 'ok'" > /dev/null
with_win "Stack high" "w.raise(); return 'ok'" > /dev/null
sleep 1
stack_order() {
    ev "global.display.sort_windows_by_stacking(global.display.list_all_windows())
        .map(w => w.get_title()).filter(t => t.startsWith('Stack')).join(' < ')"
}
expect_eq "before the switch" "$(stack_order)" '"Stack low < Stack high"'
with_win "Alpha three" "w.activate(global.get_current_time()); return 'ok'" > /dev/null
sleep 0.5
focus_title() { ev "String(global.display.focus_window?.get_title())"; }
focus_before=$(focus_title)
gjs -m "$here/display.js" only Meta-0 > /dev/null
# Something raises the lower window while the layout settles.
sleep 0.3
with_win "Stack low" "w.raise(); return 'ok'" > /dev/null
expect_eq "order changed while settling" "$(stack_order)" '"Stack high < Stack low"'
settle
expect_eq "order back after the restore" "$(stack_order)" '"Stack low < Stack high"'
expect_eq "focus unchanged" "$(focus_title)" "$focus_before"
expect_win "Stack high" 0 300 250 500 400
gjs -m "$here/display.js" all > /dev/null
settle

step "panel menu builds and lists the pins of this setup"
labels=$(ev "(() => { const i = Main.panel.statusArea['$WP_UUID']; i.menu.open(false); const t = [];
  const walk = a => { if (a instanceof imports.gi.St.Label && a.text) t.push(a.text); a.get_children().forEach(walk); };
  walk(i.menu.box); i.menu.close(false); return JSON.stringify(t); })()")
echo "   menu: $labels"
[[ $labels == *'Alpha two'* && $labels == *'Pin this window here'* && $labels == *'Put windows on their pins'* &&
    $labels == *'Remember closed windows'* ]] &&
    echo "   ok: menu content" || { echo "   FAIL: menu content"; fails=$((fails + 1)); }

# The pin item names the focused window, as of when the menu opens.
pin_item_text() {
    ev "(() => { const i = Main.panel.statusArea['$WP_UUID']; i.menu.open(false);
      const t = i._pinItem.label.text; i.menu.close(false); return t; })()"
}
with_win "Alpha one" "w.activate(global.get_current_time()); return 'ok'" > /dev/null
sleep 0.5
expect_eq "pin item names the focused window" "$(pin_item_text)" '"Pin this window here (Alpha one)"'
with_win "Alpha three" "w.activate(global.get_current_time()); return 'ok'" > /dev/null
sleep 0.5
expect_eq "pin item follows the focus" "$(pin_item_text)" '"Pin this window here (Alpha three)"'

step "rename the setup, give it back its default name, remove a pin"
ev "$ENGINE.renameSetup($ENGINE.currentSetup.key, 'Office')" > /dev/null
expect_eq "renamed" "$(setup_name)" '"Office"'
ev "$ENGINE.renameSetup($ENGINE.currentSetup.key, '  ')" > /dev/null
expect_eq "default name back" "$(setup_name)" '"2 monitors"'
ev "$ENGINE.removePin($ENGINE.pinsFor($ENGINE.currentSetup.key).find(p => p.wmClass === 'org.example.Beta').id)" > /dev/null
expect_eq "pins left" "$(ev "$ENGINE.pinsFor($ENGINE.currentSetup.key).map(p => p.title).join(',')")" '"Alpha two"'

step "the menu's exact-title switch: the pin then only takes windows with exactly its title"
ev "(() => { const i = Main.panel.statusArea['$WP_UUID']; i.menu.open(false);
  i._pinsSection._getMenuItems()[0].exactSwitch.state = true; i.menu.close(false); return 'ok'; })()" > /dev/null
expect_eq "flag saved on the pin" \
    "$(ev "String($ENGINE.pinsFor($ENGINE.currentSetup.key).find(p => p.title === 'Alpha two').exactTitle)")" '"true"'
close_win "Alpha two"
sleep 1
pids+=("$(open_app org.example.Alpha 'Alpha other')")
settle
expect_eq "Alpha other not placed on the pin (on B)" "$(with_win 'Alpha other' 'return String(w.get_monitor())')" '"0"'
grep -a -q 'Alpha other" .*skipped pin "Alpha two", it only takes windows with exactly its title' "$work/shell.log" &&
    echo "   ok: skip logged" || { echo "   FAIL: skip not logged"; fails=$((fails + 1)); }
close_win "Alpha other"
sleep 1

step "state file"
state="$work/config/window-pins/state.json"
python3 -I -c '
import json, sys
s = json.load(open(sys.argv[1]))
print("   setups:", sorted(v["name"] for v in s["setups"].values()))
print("   pins:", [(p["wmClass"], p["title"]) for p in s["pins"]])
print("   remember:", list(s["remember"]), "closed:", {k: len(v) for k, v in s["closed"].items()})
print("   open windows:", len(s["openWindows"]))
' "$state" || fails=$((fails + 1))

step "the shortcut's action shows an OSD: pinned, pin moved, can't pin"
with_win "Alpha one" "w.activate(global.get_current_time()); return 'ok'" > /dev/null
sleep 0.5
ev "$EXT._pinFromShortcut()" > /dev/null
expect_eq "OSD after pinning" "$(osd_text 1)" '"Pinned"'
sleep 2.5
ev "$EXT._pinFromShortcut()" > /dev/null
expect_eq "OSD after pinning again" "$(osd_text 1)" '"Pin moved"'
sleep 2.5
ev "global.display.unset_input_focus(global.get_current_time()); $ENGINE._lastFocusedKey = null" > /dev/null
ev "$EXT._pinFromShortcut()" > /dev/null
expect_eq "OSD without a window to pin" "$(osd_text "$(ev 'global.display.get_current_monitor()')")" "\"Can't pin this window\""
ev "$ENGINE.removePin($ENGINE.pinsFor($ENGINE.currentSetup.key).find(p => p.title === 'Alpha one').id)" > /dev/null

step "Super+Ctrl+P while the monitors change pins nothing and says so"
pin_key() { press_keys Super_L Control_L p; sleep 0.3; }
pin_count() { ev "String($ENGINE._state.pins.length)"; }
with_win "Alpha one" "w.activate(global.get_current_time()); return 'ok'" > /dev/null
sleep 0.5
pins_before=$(pin_count)
gjs -m "$here/display.js" only Meta-0 > /dev/null
expect_eq "monitors changing" "$(ev "String($ENGINE.settling)")" '"true"'
pin_key
expect_eq "OSD for Super+Ctrl+P while the monitors change" "$(current_osd)" '"Monitors are changing"'
expect_eq "nothing pinned while the monitors change" "$(pin_count)" "$pins_before"
settle
gjs -m "$here/display.js" all > /dev/null
settle

# Monitor B (index 1) has no top bar: its work area is the whole monitor.
step "pinning where another pin is: it is pinned anyway, and Super+Ctrl+P and the menu item say so"
wait_osd_hidden() {
    for _ in $(seq 100); do
        [[ $(osd_text "$1") == '"hidden"' ]] && return
        sleep 0.1
    done
}
remove_pin_of() {
    ev "$ENGINE.removePin($ENGINE.pinsFor($ENGINE.currentSetup.key).find(p => p.title === '$1').id)" > /dev/null
}
menu_pin() {
    ev "(() => { const i = Main.panel.statusArea['$WP_UUID']; i.menu.open(false);
      i._pinItem.activate(null); i.menu.close(false); return 'ok'; })()" > /dev/null
    sleep 0.3
}
pids+=("$(open_app org.example.Spot 'Spot one' 'Spot two' 'Spot three')")
pids+=("$(open_app org.example.Other 'Other one')")
settle
for title in "Other one" "Spot one" "Spot two"; do move "$title" 2000 100 500 400; done
move "Spot three" 2100 150 500 400
sleep 1
focus "Other one"
pin_key
expect_eq "OSD for the first pin at a place" "$(osd_text 1)" '"Pinned"'
wait_osd_hidden 1
pin_key
expect_eq "OSD for moving a pin where only it is" "$(osd_text 1)" '"Pin moved"'
wait_osd_hidden 1
focus "Spot one"
pin_key
expect_eq "OSD for a pin where another app's pin is" "$(osd_text 1)" \
    '"Pinned · same place as the org.example.Other pin"'
wait_osd_hidden 1
focus "Spot two"
pin_key
expect_eq "OSD for a pin where two other pins are" "$(osd_text 1)" '"Pinned · same place as 2 other pins"'
expect_eq "all three pinned" \
    "$(ev "$ENGINE.pinsFor($ENGINE.currentSetup.key).map(p => p.title)
        .filter(t => /^(Spot|Other) /.test(t)).sort().join(',')")" \
    '"Other one,Spot one,Spot two"'
wait_osd_hidden 1
remove_pin_of "Other one"
pin_key
expect_eq "OSD for a pin moved where a pin of the same app is" "$(osd_text 1)" \
    '"Pin moved · same place as the \"Spot one\" pin"'
wait_osd_hidden 1
focus "Spot three"
pin_key
expect_eq "OSD for a pin overlapping others" "$(osd_text 1)" '"Pinned"'
wait_osd_hidden 1
focus "Spot three"
menu_pin
expect_eq "no OSD from the menu item where no other pin is" "$(osd_text 1)" '"hidden"'
move "Spot three" 2000 100 500 400
sleep 1
focus "Spot three"
menu_pin
expect_eq "OSD from the menu item where other pins are" "$(osd_text 1)" \
    '"Pin moved · same place as 2 other pins"'
wait_osd_hidden 1

for title in "Spot one" "Spot two" "Spot three"; do
    remove_pin_of "$title"
    close_win "$title"
done
close_win "Other one"
sleep 1

# The shortcuts are pressed on a virtual keyboard, so their default keys in
# the schema are what is tested. The only other pin of this setup now is
# "Alpha two", with Exact title on and its window closed: "Alpha one" and
# "Alpha three" must not take it. "Beta y" holds a removed pin.
step "put windows on their pins: Super+Ctrl+Alt+P for all, Super+Ctrl+Shift+P for the focused one"
put_all() { press_keys Super_L Control_L Alt_L p; sleep 0.3; }
put_focused() { press_keys Super_L Control_L Shift_L p; sleep 0.3; }
held_pin_title() {
    with_win "$1" "const id = $ENGINE._state.openWindows[String(w.get_stable_sequence())].pins[$ENGINE.currentSetup.key];
        return $ENGINE.pinsFor($ENGINE.currentSetup.key).find(p => p.id === id)?.title ?? 'none'"
}
pids+=("$(open_app org.example.Put 'Put one' 'Put two' 'Put spare')")
pids+=("$(open_app org.example.Loose 'Loose one')")
settle
move "Put one" 2100 150 400 300
move "Put two" 300 600 450 300
move "Put spare" 700 100 400 300
move "Loose one" 800 450 400 300
sleep 1
expect_eq "pin made" "$(pin_window 'Put one')" '"Put one"'
expect_eq "pin made" "$(pin_window 'Put two')" '"Put two"'
put_one_rect=$(saved_rect "Put one")
put_two_rect=$(saved_rect "Put two")
put_one_frame=$(frame_flags "Put one")
put_two_frame=$(frame_flags "Put two")
spare_frame=$(frame_flags "Put spare")
loose_frame=$(frame_flags "Loose one")
alpha_one_frame=$(frame_flags "Alpha one")
alpha_three_frame=$(frame_flags "Alpha three")
move "Put one" 500 100 400 300
move "Put two" 2300 500 450 300
sleep 1.5
expect_eq "the move off its pin is recorded" \
    "$([[ $(saved_rect 'Put one') != "$put_one_rect" ]] && echo yes)" yes
log_mark=$(wc -l < "$work/shell.log")
put_all
expect_eq "OSD" "$(current_osd)" '"Put 2 windows on their pins"'
settle
expect_eq "Put one back on its pin" "$(frame_flags 'Put one')" "$put_one_frame"
expect_eq "Put two back on its pin" "$(frame_flags 'Put two')" "$put_two_frame"
expect_eq "Put one's spot recorded on its pin" "$(saved_rect 'Put one')" "$put_one_rect"
expect_eq "Put two's spot recorded on its pin" "$(saved_rect 'Put two')" "$put_two_rect"
tail -n +"$((log_mark + 1))" "$work/shell.log" | grep -a -q 'recorded org.example.Put "Put one"' &&
    echo "   ok: recorded once found on its pin" || { echo "   FAIL: not recorded"; fails=$((fails + 1)); }
expect_eq "Put spare (both pins of its app held) untouched" "$(frame_flags 'Put spare')" "$spare_frame"
expect_eq "Put spare holds no pin" "$(held_pin_title 'Put spare')" '"none"'
expect_eq "Loose one (no pin) untouched" "$(frame_flags 'Loose one')" "$loose_frame"
expect_eq "Alpha one (only an exact-title pin) untouched" "$(frame_flags 'Alpha one')" "$alpha_one_frame"
expect_eq "Alpha three untouched" "$(frame_flags 'Alpha three')" "$alpha_three_frame"

move "Put one" 500 100 400 300
move "Put two" 2300 500 450 300
sleep 1.5
with_win "Put two" "w.activate(global.get_current_time()); return 'ok'" > /dev/null
sleep 0.5
put_focused
expect_eq "OSD on the pin's monitor" "$(osd_text 0)" '"Put on its pin"'
settle
expect_eq "the focused window is back on its pin" "$(frame_flags 'Put two')" "$put_two_frame"
expect_eq "its spot recorded on its pin" "$(saved_rect 'Put two')" "$put_two_rect"
expect_eq "the other pinned window is left where it is" "$(frame_flags 'Put one')" '"0 500 100 400 300 0"'
with_win "Loose one" "w.activate(global.get_current_time()); return 'ok'" > /dev/null
sleep 0.5
put_focused
expect_eq "OSD for a window without a pin" "$(current_osd)" '"No pin for this window"'
settle 1
expect_eq "Loose one untouched" "$(frame_flags 'Loose one')" "$loose_frame"

step "the menu item: a window without a pin of its own takes a free pin by title"
close_win "Put one"
sleep 1
menu_put() {
    ev "(() => { const i = Main.panel.statusArea['$WP_UUID']; i.menu.open(false);
      const sensitive = i._putItem.sensitive; if (sensitive) i._putItem.activate(null);
      i.menu.close(false); return String(sensitive); })()"
}
expect_eq "menu item enabled" "$(menu_put)" '"true"'
settle
expect_eq "Put spare on the free pin of Put one" "$(frame_flags 'Put spare')" "$put_one_frame"
expect_eq "Put spare holds that pin" "$(held_pin_title 'Put spare')" '"Put one"'
expect_eq "Put two still on its own pin" "$(frame_flags 'Put two')" "$put_two_frame"
expect_eq "Put spare's spot recorded on the pin" "$(saved_rect 'Put spare')" "$put_one_rect"
for title in "Put two" "Put spare" "Loose one"; do close_win "$title"; done
for title in "Put one" "Put two"; do
    ev "$ENGINE.removePin($ENGINE.pinsFor($ENGINE.currentSetup.key).find(p => p.title === '$title').id)" > /dev/null
done
sleep 1

step "reload a new version without restarting the shell"
ext_dir="$work/data/gnome-shell/extensions/$WP_UUID"
# Always the nested shell's extension directory and log, never the user's.
install_nested() {
    XDG_DATA_HOME="$work/data" WP_SHELL_LOG="$work/shell.log" \
        "$here/../../tools/install.sh" --dest "$ext_dir" "$@"
}
version_a=$(cat "$ext_dir/current")
grep -a -q "running version $version_a\$" "$work/shell.log" &&
    echo "   ok: version A ($version_a) is running" || { echo "   FAIL: version A not running"; fails=$((fails + 1)); }
summary() {
    ev "(() => { const s = $ENGINE._state;
      return s.pins.map(p => p.title).join(',') + ' / ' +
        Object.entries(s.openWindows).map(([k, w]) => k + ':' + Object.keys(w.spots).length).join(','); })()"
}
before=$(summary)
# Version B: the same code with a changed log line deep in shell/, to
# show that every module is imported afresh.
src_b="$work/src-b"
rm -rf "$src_b"
cp -r "$here/../../src" "$src_b"
sed -i 's/enabled in setup/enabled (variant B) in setup/' "$src_b/shell/engine.js"
out=$(install_nested --src "$src_b")
echo "$out" | sed 's/^/   | /'
version_b=$(cat "$ext_dir/current")
[[ $out == *"Reloaded: version $version_b is running."* ]] &&
    echo "   ok: version B ($version_b) reported running" || { echo "   FAIL: reload not confirmed"; fails=$((fails + 1)); }
grep -a -q 'enabled (variant B) in setup' "$work/shell.log" &&
    echo "   ok: version B's code ran" || { echo "   FAIL: version B's code did not run"; fails=$((fails + 1)); }
expect_eq "pins and open-window spots survive the reload" "$(summary)" "$before"
expect_eq "panel indicators of window-pins" \
    "$(ev "String(Main.panel.get_children().flatMap(box => box.get_children())
        .map(c => c.get_first_child()?.constructor.\$gtype.name ?? '')
        .filter(n => n.startsWith('WindowPins_Indicator') || n.includes('indicator_Indicator')).length)")" '"1"'
expect_eq "the shortcuts are registered" "$(shortcuts_registered)" '"true true true"'
recorded_before=$(grep -a -c 'recorded org.example.Alpha "Alpha one"' "$work/shell.log")
move "Alpha one" 2110 210 400 300
sleep 1.5
expect_eq "one engine records a move (no leftover from version A)" \
    "$(($(grep -a -c 'recorded org.example.Alpha "Alpha one"' "$work/shell.log") - recorded_before))" "1"
move "Alpha one" 2100 200 400 300
sleep 1
gjs -m "$here/display.js" only Meta-0 > /dev/null
settle
gjs -m "$here/display.js" all > /dev/null
settle
expect_win "Alpha one" 1 2100 200 400 300

step "a broken version: a clear log line, and the previous version keeps running"
src_c="$work/src-c"
rm -rf "$src_c"
cp -r "$here/../../src" "$src_c"
echo 'this is not JavaScript' >> "$src_c/shell/engine.js"
out=$(install_nested --src "$src_c" 2>&1)
echo "$out" | sed 's/^/   | /'
version_c=$(cat "$ext_dir/current")
grep -a -q "cannot load version $version_c: SyntaxError" "$work/shell.log" &&
    echo "   ok: the failure is logged" || { echo "   FAIL: no failure line"; fails=$((fails + 1)); }
grep -a -q "running version $version_b (the previous version, since the current one failed)" "$work/shell.log" &&
    echo "   ok: version B runs again" || { echo "   FAIL: version B not running"; fails=$((fails + 1)); }
expect_eq "state still there" "$(summary)" "$before"

step "a changed loader is not reloaded: log out once"
echo '// changed' >> "$ext_dir/extension.js"
out=$(install_nested)
echo "$out" | sed 's/^/   | /'
[[ $out == *"log out and back in once"* ]] &&
    echo "   ok: asks to log out" || { echo "   FAIL: no log-out message"; fails=$((fails + 1)); }
expect_eq "still running version B" \
    "$(grep -a 'running version' "$work/shell.log" | tail -1 | sed 's/^.*running version \([^ ]*\).*$/\1/')" "$version_b"

step "shell restart (like logout or reboot) with a remembered app's window still open"
move "Gamma other" 2300 500 450 300
sleep 3.5 # recorded and saved

# A real grab (Meta.Window.begin_grab_op) crashes the headless shell,
# which has no pointer, so the signal Mutter emits for one is emitted
# by hand.
step "a new window the user grabs before it is placed is left alone, even with a matching pin"
close_win "Alpha two"
sleep 1
pids+=("$(open_app org.example.Alpha 'Alpha two')")
with_win "Alpha two" "global.display.emit('grab-op-begin', w, imports.gi.Meta.GrabOp.MOVING); return 'ok'" > /dev/null
settle
grep -a -q 'new org.example.Alpha "Alpha two" .*left alone, the user moved or resized it first' "$work/shell.log" &&
    echo "   ok: grabbed window left alone" || { echo "   FAIL: grabbed window was placed"; fails=$((fails + 1)); }
expect_eq "Alpha two not on its pin" "$(with_win 'Alpha two' 'return String(w.get_monitor())')" '"0"'

stop_session
open_after_stop=$(python3 -I -c '
import json, sys
s = json.load(open(sys.argv[1]))
print(sum(1 for w in s["openWindows"].values() if w["title"] == "Gamma other"))
' "$state")
echo "   (\"Gamma other\" still among open windows in the saved state: $open_after_stop)"
mv "$work/shell.log" "$work/shell-1.log"
start_session
wp_wait_shell || exit 1
pids+=("$(open_app org.example.Gamma 'Gamma other')")
settle
expect_win "Gamma other" 1 2300 500 450 300

echo
echo "journal (debug log):"
journal | tail -n "${WP_JOURNAL_LINES:-40}"
grep -a -E 'JS ERROR|JS WARNING|TypeError|ReferenceError' "$work/shell.log" | grep -v -E 'NM.Object|Gvc' | head -5

echo
if ((fails)); then
    echo "e2e: $fails check(s) failed"
    exit 1
fi
echo "e2e: all checks passed"
