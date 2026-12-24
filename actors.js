// SPDX-License-Identifier: GPL-2.0-or-later

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

/*
 * The dock's scroll view tells GNOME it only covers the dock's own box, so
 * anything drawn past that edge would be skipped on redraw. While icons are
 * big, this effect widens the area GNOME redraws for it (not the dock's size).
 */
export const GrowPaintArea = GObject.registerClass(
class GrowPaintArea extends Clutter.Effect {
    _init(side) {
        super._init();
        this._side = side;
        this.out = 0;      // past the dock's open edge
        this.along = 0;    // past both ends of the dock
    }

    vfunc_modify_paint_volume(volume) {
        const origin = volume.get_origin();
        let width = volume.get_width();
        let height = volume.get_height();
        switch (this._side) {
        case St.Side.LEFT:
            width += this.out;
            break;
        case St.Side.RIGHT:
            origin.x -= this.out;
            width += this.out;
            break;
        case St.Side.TOP:
            height += this.out;
            break;
        case St.Side.BOTTOM:
            origin.y -= this.out;
            height += this.out;
            break;
        }
        if (this._side === St.Side.LEFT || this._side === St.Side.RIGHT) {
            origin.y -= this.along;
            height += 2 * this.along;
        } else {
            origin.x -= this.along;
            width += 2 * this.along;
        }
        volume.set_origin(origin);
        volume.set_width(width);
        volume.set_height(height);
        return true;
    }
});

/*
 * The scroll view also only reacts to the pointer inside its own box, so the
 * part of a big icon that sticks out past the dock would let clicks fall
 * through to the window behind it. This invisible layer sits just under the
 * dock, takes the pointer only where a big icon is drawn, and passes clicks
 * on to that icon.
 */
export const OverflowCatcher = GObject.registerClass(
class OverflowCatcher extends Clutter.Actor {
    _init(hook) {
        super._init({reactive: true, name: 'dock-magnifier-overflow'});
        this._hook = hook;
        this._pressed = null;
        this.rects = [];   // [{x1, y1, x2, y2, actor}] in stage coordinates, topmost last
    }

    vfunc_pick(context) {
        const [ax, ay] = this.get_transformed_position();
        for (const r of this.rects) {
            this.pick_box(context, new Clutter.ActorBox({
                x1: r.x1 - ax, y1: r.y1 - ay,
                x2: r.x2 - ax, y2: r.y2 - ay,
            }));
        }
    }

    vfunc_motion_event(event) {
        const [x, y] = event.get_coords();
        this._hook.pointerOverflow(x, y, this.iconAt(x, y));
        return Clutter.EVENT_STOP;
    }

    vfunc_leave_event() {
        this._hook.pointerLeft();
        return Clutter.EVENT_PROPAGATE;
    }

    vfunc_button_press_event(event) {
        this._pressed = this.iconAt(...event.get_coords());
        return Clutter.EVENT_STOP;
    }

    vfunc_button_release_event(event) {
        const icon = this.iconAt(...event.get_coords());
        const pressed = this._pressed;
        this._pressed = null;
        if (!icon || icon !== pressed)
            return Clutter.EVENT_STOP;

        const button = event.get_button();
        if (button === Clutter.BUTTON_SECONDARY && icon.popupMenu)
            icon.popupMenu();
        else if (icon.toggle_mode)
            icon.checked = !icon.checked;   // Show Apps
        else
            icon.emit('clicked', button);   // app icons: launch or focus
        return Clutter.EVENT_STOP;
    }

    vfunc_scroll_event() {
        return Clutter.EVENT_STOP;
    }

    iconAt(x, y) {
        for (let i = this.rects.length - 1; i >= 0; i--) {
            const r = this.rects[i];
            if (x >= r.x1 && x < r.x2 && y >= r.y1 && y < r.y2)
                return r.actor;
        }
        return null;
    }

    clear() {
        this.rects = [];
        this._pressed = null;
    }
});
