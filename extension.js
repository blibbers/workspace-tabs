import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const BAR_HEIGHT = 28;
const LABEL_MAX_CHARS = 32;

/**
 * A per-monitor tab bar that sits at the very top of the screen as its own
 * chrome element — completely independent of GNOME's built-in panel.
 * This way it works regardless of dash-to-panel or other panel extensions.
 */
const MonitorTabBar = GObject.registerClass(
class MonitorTabBar extends St.Widget {
    _init(monitor) {
        super._init({
            style_class: 'wst-bar',
            reactive: true,
            track_hover: true,
            layout_manager: new Clutter.BinLayout(),
        });

        this._monitor = monitor;
        this._windowTracker = Shell.WindowTracker.get_default();

        // Inner scrollable container for the tabs
        this._tabsBox = new St.BoxLayout({
            style_class: 'wst-tabs-box',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            x_align: Clutter.ActorAlign.START,
        });

        const scroll = new St.ScrollView({
            style_class: 'wst-scroll',
            hscrollbar_policy: St.PolicyType.EXTERNAL,
            vscrollbar_policy: St.PolicyType.NEVER,
            x_expand: true,
            y_expand: true,
        });
        scroll.set_child(this._tabsBox);
        this.add_child(scroll);

        this._positionOnMonitor();
    }

    _positionOnMonitor() {
        const m = this._monitor;
        this.set_position(m.x, m.y);
        this.set_size(m.width, BAR_HEIGHT);
    }

    updateMonitor(monitor) {
        this._monitor = monitor;
        this._positionOnMonitor();
    }

    getMonitorIndex() {
        return this._monitor.index;
    }

    refresh(windows, focusedWindow) {
        this._tabsBox.destroy_all_children();

        if (windows.length === 0) {
            this._tabsBox.add_child(new St.Label({
                text: '(empty)',
                style_class: 'wst-empty',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            return;
        }

        for (const win of windows) {
            const btn = new St.Button({
                style_class: 'wst-tab',
                reactive: true,
                can_focus: true,
                track_hover: true,
                y_align: Clutter.ActorAlign.CENTER,
                x_expand: false,
            });

            if (win === focusedWindow)
                btn.add_style_class_name('active');
            if (win.minimized)
                btn.add_style_class_name('minimized');

            const inner = new St.BoxLayout({
                style_class: 'wst-tab-inner',
                y_align: Clutter.ActorAlign.CENTER,
            });

            // Icon
            const app = this._windowTracker.get_window_app(win);
            if (app) {
                const icon = app.create_icon_texture(16);
                if (icon) {
                    icon.set({
                        y_align: Clutter.ActorAlign.CENTER,
                        style_class: 'wst-tab-icon',
                    });
                    inner.add_child(icon);
                }
            }

            // Label
            let label = this._buildLabel(win);
            inner.add_child(new St.Label({
                text: label,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'wst-tab-label',
            }));

            btn.set_child(inner);

            btn.connect('clicked', () => {
                if (win.has_focus() && !win.minimized)
                    win.minimize();
                else {
                    if (win.minimized) win.unminimize();
                    Main.activateWindow(win);
                }
            });

            btn.connect('button-press-event', (_a, ev) => {
                if (ev.get_button() === Clutter.BUTTON_MIDDLE) {
                    win.delete(global.get_current_time());
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            });

            this._tabsBox.add_child(btn);
        }
    }

    _buildLabel(win) {
        const title = win.get_title();
        if (!title || title.length === 0)
            return 'Window';
        if (title.length > LABEL_MAX_CHARS)
            return title.substring(0, LABEL_MAX_CHARS - 1) + '…';
        return title;
    }
});


export default class WorkspaceTabsExtension extends Extension {
    enable() {
        this._bars = [];
        this._signals = [];
        this._wsSignals = [];
        this._winSignals = new Map();
        this._refreshQueued = false;
        this._windowTracker = Shell.WindowTracker.get_default();

        this._createBars();

        // Monitor layout changes
        this._sig(Main.layoutManager, 'monitors-changed', () => {
            this._destroyBars();
            this._createBars();
            this._queueRefresh();
        });

        // Workspace changes
        this._sig(global.workspace_manager, 'active-workspace-changed', () => {
            this._rebindWorkspace();
            this._queueRefresh();
        });
        this._sig(global.workspace_manager, 'workspace-added', () => this._queueRefresh());
        this._sig(global.workspace_manager, 'workspace-removed', () => this._queueRefresh());

        // Window events
        this._sig(global.display, 'window-created', (_d, win) => {
            this._trackWindow(win);
            this._queueRefresh();
        });
        this._sig(global.display, 'notify::focus-window', () => this._queueRefresh());
        this._sig(global.display, 'restacked', () => this._queueRefresh());

        // Track existing windows
        for (const actor of global.get_window_actors()) {
            if (actor.meta_window)
                this._trackWindow(actor.meta_window);
        }

        this._rebindWorkspace();
        this._refresh();
    }

    disable() {
        // Disconnect global signals
        for (const [obj, id] of this._signals) {
            try { obj.disconnect(id); } catch (_) {}
        }
        this._signals = [];

        // Disconnect workspace signals
        for (const [obj, id] of this._wsSignals) {
            try { obj.disconnect(id); } catch (_) {}
        }
        this._wsSignals = [];

        // Disconnect window signals
        for (const [win, ids] of this._winSignals) {
            for (const id of ids) {
                try { win.disconnect(id); } catch (_) {}
            }
        }
        this._winSignals.clear();

        this._destroyBars();
    }

    _sig(obj, signal, handler) {
        const id = obj.connect(signal, handler);
        this._signals.push([obj, id]);
    }

    _createBars() {
        for (const monitor of Main.layoutManager.monitors) {
            const bar = new MonitorTabBar(monitor);
            Main.layoutManager.addChrome(bar, {
                affectsStruts: true,
                trackFullscreen: true,
            });
            this._bars.push(bar);
        }
    }

    _destroyBars() {
        for (const bar of this._bars) {
            Main.layoutManager.removeChrome(bar);
            bar.destroy();
        }
        this._bars = [];
    }

    _trackWindow(win) {
        if (!win || this._winSignals.has(win)) return;
        const ids = [];
        ids.push(win.connect('notify::title', () => this._queueRefresh()));
        ids.push(win.connect('notify::minimized', () => this._queueRefresh()));
        ids.push(win.connect('workspace-changed', () => this._queueRefresh()));
        ids.push(win.connect('unmanaged', () => {
            this._untrackWindow(win);
            this._queueRefresh();
        }));
        this._winSignals.set(win, ids);
    }

    _untrackWindow(win) {
        const ids = this._winSignals.get(win);
        if (!ids) return;
        for (const id of ids) {
            try { win.disconnect(id); } catch (_) {}
        }
        this._winSignals.delete(win);
    }

    _rebindWorkspace() {
        for (const [obj, id] of this._wsSignals) {
            try { obj.disconnect(id); } catch (_) {}
        }
        this._wsSignals = [];
        const ws = global.workspace_manager.get_active_workspace();
        if (!ws) return;
        let id = ws.connect('window-added', (_ws, win) => {
            this._trackWindow(win);
            this._queueRefresh();
        });
        this._wsSignals.push([ws, id]);
        id = ws.connect('window-removed', () => this._queueRefresh());
        this._wsSignals.push([ws, id]);
    }

    _queueRefresh() {
        if (this._refreshQueued) return;
        this._refreshQueued = true;
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._refreshQueued = false;
            this._refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    _refresh() {
        const ws = global.workspace_manager.get_active_workspace();
        if (!ws) return;

        const focused = global.display.get_focus_window();

        // Get all normal windows on this workspace
        const allWindows = global.display
            .get_tab_list(Meta.TabList.NORMAL_ALL, ws)
            .filter(w => w && !w.skip_taskbar)
            .sort((a, b) => a.get_stable_sequence() - b.get_stable_sequence());

        // Group by monitor
        for (const bar of this._bars) {
            const monIdx = bar.getMonitorIndex();
            const monWindows = allWindows.filter(w => w.get_monitor() === monIdx);
            bar.refresh(monWindows, focused);
        }
    }
}
