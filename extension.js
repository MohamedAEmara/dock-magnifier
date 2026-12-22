// SPDX-License-Identifier: GPL-2.0-or-later
//
// Dock Magnifier: macOS-style hover magnification for Ubuntu Dock and
// Dash to Dock, without making the dock wider.

import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {DockHook} from './dockHook.js';

// The name Ubuntu Dock and Dash to Dock give each dock they create.
const DOCK_NAME = 'dashtodockContainer';

export default class DockMagnifierExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._hooks = new Map();   // dock -> DockHook
        this._scanId = 0;
        // The dock extension adds a dock here for each monitor, and replaces
        // them when monitors or its settings change. A hook notices by itself
        // when its dock goes away.
        this._childAddedId = Main.uiGroup.connect('child-added', (_group, actor) => {
            if (actor.name === DOCK_NAME)
                this._queueScan();
        });
        this._queueScan();
    }

    disable() {
        Main.uiGroup.disconnect(this._childAddedId);
        this._childAddedId = 0;
        if (this._scanId)
            GLib.source_remove(this._scanId);
        this._scanId = 0;
        for (const hook of this._hooks.values())
            hook.destroy();
        this._hooks = null;
        this._settings = null;
    }

    /* A new dock is still being built when it is added, so wait until idle. */
    _queueScan() {
        if (this._scanId)
            return;
        this._scanId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._scanId = 0;
            this._hookDocks();
            return GLib.SOURCE_REMOVE;
        });
    }

    _hookDocks() {
        for (const dock of Main.uiGroup.get_children()) {
            if (dock.name !== DOCK_NAME || this._hooks.has(dock))
                continue;
            const hook = new DockHook(dock, this._settings, () => this._hooks.delete(dock));
            this._hooks.set(dock, hook);
        }
    }
}
