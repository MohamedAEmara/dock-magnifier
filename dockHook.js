// SPDX-License-Identifier: GPL-2.0-or-later

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {GrowPaintArea, OverflowCatcher} from './actors.js';
import {SharpIcons} from './sharpIcons.js';

const SMOOTHING_MS = 45;   // how quickly icons follow the pointer
const SETTLE = 0.001;      // a scale this close to its target has arrived

/* Where each icon grows from: the screen edge the dock is attached to. */
const PIVOTS = {
    [St.Side.LEFT]: [0, 0.5],
    [St.Side.RIGHT]: [1, 0.5],
    [St.Side.TOP]: [0.5, 0],
    [St.Side.BOTTOM]: [0.5, 1],
};

/*
 * Magnifies the icons of one dock. Icons are only scaled (and, with "spread",
 * moved along the dock) with Clutter transforms. Transforms never change an
 * actor's allocation, so the dock keeps its size, the space it reserves stays
 * the same and windows keep their width.
 */
export class DockHook {
    constructor(dock, settings, onDestroy) {
        this._dock = dock;
        this._dash = dock.dash;
        this._settings = settings;
        this._onDestroy = onDestroy;
        this._side = dock.position;
        this._vertical = this._side === St.Side.LEFT || this._side === St.Side.RIGHT;

        this._pointer = null;       // pointer position along the dock, or null
        this._states = new Map();   // icon actor -> {item, k, target, shift, size, destroyId}
        this._order = [];           // the dock's items in order along the dock
        this._hovered = null;
        this._lastFrame = 0;
        this._unclipped = false;
        this._releaseCheckId = 0;

        this._sharp = new SharpIcons();
        this._grow = new GrowPaintArea(this._side);
        this._catcher = new OverflowCatcher(this);
        this._timeline = new Clutter.Timeline({actor: dock, duration: 1000, repeat_count: -1});

        this._signals = [];
        this._connect(this._timeline, 'new-frame', () => this._step());
        this._connect(dock._box, 'captured-event', (_box, event) => this._onEvent(event));
        this._connect(dock._box, 'notify::hover', () => {
            if (!dock._box.hover)
                this.pointerLeft();
        });
        // By the time the dock reports it is going away, most of its parts are
        // already gone, so there is nothing of it left to restore.
        this._connect(dock, 'destroy', () => this.destroy(true));
        this._connect(settings, 'changed', () => {
            this._sizeGrowArea();
            this._retarget();
        });
    }

    _connect(obj, signal, callback) {
        this._signals.push([obj, obj.connect(signal, callback)]);
    }

    _onEvent(event) {
        const type = event.type();
        if (type === Clutter.EventType.MOTION || type === Clutter.EventType.ENTER)
            this._setPointer(...event.get_coords());
        return Clutter.EVENT_PROPAGATE;
    }

    _setPointer(x, y) {
        this._pointer = this._vertical ? y : x;
        this._retarget();
    }

    /* The pointer is over the part of a big icon outside the dock. */
    pointerOverflow(x, y, icon) {
        this._setPointer(x, y);
        this._hoverIcon(icon);
    }

    /*
     * The pointer left the dock or the overflow layer. Moving from one to the
     * other is not leaving, so check where the pointer is once events settle.
     */
    pointerLeft() {
        if (this._releaseCheckId)
            return;
        this._releaseCheckId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._releaseCheckId = 0;
            const [x, y] = global.get_pointer();
            const onBigIcon = this._unclipped && this._catcher.iconAt(x, y);
            if (!this._dock._box.hover && !onBigIcon) {
                this._hoverIcon(null);
                this._pointer = null;
                this._retarget();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _hoverIcon(icon) {
        if (this._hovered === icon)
            return;
        this._hovered?.sync_hover();
        this._hovered = icon;
        if (icon)
            icon.hover = true;   // shows the dock's own name label and highlight
    }

    /* The dock's items in order along the dock, Show Apps included. */
    _items() {
        // Separators have no child: they never grow, but slide along in "spread".
        const items = this._dash._box.get_children()
            .filter(item => item.visible && item.mapped);
        const showApps = this._dash._showAppsIcon;
        if (showApps.visible && showApps.mapped)
            items.push(showApps);

        return items.map(item => {
            const r = item.get_transformed_extents();
            const along = this._vertical
                ? r.origin.y + r.size.height / 2
                : r.origin.x + r.size.width / 2;
            const size = this._vertical ? item.height : item.width;
            return {item, actor: item.child ?? item, along, size, fixed: !item.child};
        }).sort((a, b) => a.along - b.along);
    }

    _state(actor, item) {
        let st = this._states.get(actor);
        if (!st) {
            st = {item, k: 1, target: 1, shift: 0, size: 0};
            actor.set_pivot_point(...PIVOTS[this._side]);
            st.destroyId = actor.connect('destroy', () => {
                this._states.delete(actor);
                if (this._hovered === actor)
                    this._hovered = null;
            });
            this._states.set(actor, st);
        }
        st.item = item;
        return st;
    }

    _retarget() {
        const mag = this._settings.get_double('magnification');
        const reach = this._settings.get_double('reach');
        const items = this._items();
        this._order = items;

        for (const {item, actor, along, size, fixed} of items) {
            const st = this._state(actor, item);
            st.size = fixed ? 0 : size;
            if (fixed || this._pointer === null || mag <= 1) {
                st.target = 1;
                continue;
            }
            const range = reach * size;
            const distance = Math.abs(this._pointer - along);
            st.target = distance < range
                ? 1 + (mag - 1) * (Math.cos(Math.PI * distance / range) + 1) / 2
                : 1;
            if (st.target > 1)
                this._sharp.sharpen(actor, mag);
        }

        // Icons that left the dock go back to normal.
        const present = new Set(items.map(i => i.actor));
        for (const [actor, st] of this._states) {
            if (!present.has(actor))
                st.target = 1;
        }
        this._start();
    }

    _start() {
        if ([...this._states.values()].some(st => st.target !== 1))
            this._unclip();
        if (!this._timeline.is_playing()) {
            this._lastFrame = 0;
            this._timeline.start();
        }
    }

    /* One animation frame: every icon eases towards its target size. */
    _step() {
        const now = GLib.get_monotonic_time() / 1000;
        const dt = this._lastFrame ? Math.min(64, now - this._lastFrame) : 16;
        this._lastFrame = now;
        const ease = St.Settings.get().enable_animations ? 1 - Math.exp(-dt / SMOOTHING_MS) : 1;

        let moving = false;
        for (const st of this._states.values()) {
            st.k += (st.target - st.k) * ease;
            if (Math.abs(st.target - st.k) < SETTLE)
                st.k = st.target;
            else
                moving = true;
        }

        // With "spread", neighbours slide along the dock so big icons don't
        // overlap. Still transforms only, so the dock's size is untouched.
        const spread = this._settings.get_boolean('spread');
        const order = this._order.filter(o => this._states.has(o.actor));
        const growth = o => spread ? o.size * (this._states.get(o.actor).k - 1) : 0;
        let offset = -order.reduce((sum, o) => sum + growth(o), 0) / 2;
        for (const o of order) {
            const g = growth(o);
            this._states.get(o.actor).shift = offset + g / 2;
            offset += g;
        }

        for (const [actor, st] of this._states)
            this._apply(actor, st);

        // Where the big icons are drawn, for the overflow layer.
        this._catcher.rects = order
            .filter(o => this._states.get(o.actor).k > 1.001)
            .map(o => {
                const r = o.actor.get_transformed_extents();
                return {
                    x1: r.origin.x, y1: r.origin.y,
                    x2: r.origin.x + r.size.width, y2: r.origin.y + r.size.height,
                    actor: o.actor,
                };
            });

        if (!moving) {
            this._timeline.stop();
            if ([...this._states.values()].every(st => st.k === 1))
                this._reset();
        }
    }

    _apply(actor, st) {
        actor.set_scale(st.k, st.k);
        if (this._vertical)
            actor.translation_y = st.shift;
        else
            actor.translation_x = st.shift;

        // Keep the app name label next to the grown icon instead of under it.
        if (st.item === actor)
            return;
        const label = st.item.label;
        const grow = (st.k - 1) * (this._vertical ? actor.width : actor.height);
        const out = this._side === St.Side.LEFT || this._side === St.Side.TOP ? grow : -grow;
        if (this._vertical) {
            label.translation_x = out;
            label.translation_y = st.shift;
        } else {
            label.translation_y = out;
            label.translation_x = st.shift;
        }
    }

    /* The dock crops its contents to its own box; lift that while icons are big. */
    _unclip() {
        if (this._unclipped)
            return;
        this._unclipped = true;

        // The dock's slider crops the dock's box again on every layout.
        const box = this._dock._box;
        box.remove_clip();
        this._clipId = box.connect('notify::has-clip', () => {
            if (box.has_clip)
                box.remove_clip();
        });

        this._viewportClip = this._dash._boxContainer.clip_to_view;
        this._dash._boxContainer.clip_to_view = false;

        // The edge-fade effect draws the icons into a buffer the size of the
        // dock, which would crop the big icons. Pause it meanwhile.
        const scroll = this._dash._scrollView;
        this._fades = scroll.get_effects()
            .filter(e => e instanceof St.ScrollViewFade && e.enabled);
        for (const fade of this._fades)
            fade.enabled = false;
        scroll.add_effect(this._grow);
        this._sizeGrowArea();

        this._dock.get_parent().insert_child_below(this._catcher, this._dock);
    }

    _sizeGrowArea() {
        if (!this._unclipped)
            return;
        const mag = this._settings.get_double('magnification');
        const reach = this._settings.get_double('reach');
        const size = Math.max(64, ...[...this._states.values()].map(st => st.size));
        const out = Math.ceil(size * (mag - 1)) + 16;
        const along = Math.ceil(size * (mag - 1) * (reach + 1)) + 16;
        this._grow.out = out;
        this._grow.along = along;
        this._dash._scrollView.queue_redraw();

        // The overflow layer covers the dock plus everywhere a big icon can reach.
        const r = this._dock._box.get_transformed_extents();
        let x = r.origin.x, y = r.origin.y, w = r.size.width, h = r.size.height;
        if (this._vertical) {
            y -= along;
            h += 2 * along;
            w += out;
            if (this._side === St.Side.RIGHT)
                x -= out;
        } else {
            x -= along;
            w += 2 * along;
            h += out;
            if (this._side === St.Side.BOTTOM)
                y -= out;
        }
        this._catcher.set_position(Math.floor(x), Math.floor(y));
        this._catcher.set_size(Math.ceil(w), Math.ceil(h));
    }

    _reclip() {
        if (!this._unclipped)
            return;
        this._unclipped = false;
        this._catcher.clear();
        this._catcher.get_parent().remove_child(this._catcher);

        this._dock._box.disconnect(this._clipId);
        this._clipId = 0;
        this._dock._slider.queue_relayout();   // the slider puts its crop back

        this._dash._boxContainer.clip_to_view = this._viewportClip;
        this._dash._scrollView.remove_effect(this._grow);
        for (const fade of this._fades)
            fade.enabled = true;
        this._fades = null;
    }

    /* Everything back to exactly how the dock left it. */
    _reset() {
        this._hoverIcon(null);
        for (const [actor, st] of this._states) {
            actor.set_scale(1, 1);
            actor.translation_x = actor.translation_y = 0;
            if (st.item !== actor)
                st.item.label.translation_x = st.item.label.translation_y = 0;
            actor.disconnect(st.destroyId);
        }
        this._states.clear();
        this._sharp.restoreAll();
        this._reclip();
    }

    /* With dockGone, the dock is being destroyed and is left untouched. */
    destroy(dockGone = false) {
        for (const [obj, id] of this._signals)
            obj.disconnect(id);
        this._signals = null;
        this._timeline.stop();
        this._timeline = null;

        if (dockGone) {
            this._states.clear();
            this._hovered = null;
        } else {
            this._reset();
        }
        this._sharp.destroy(dockGone);
        this._sharp = null;
        this._grow = null;

        this._catcher.destroy();
        this._catcher = null;
        if (this._releaseCheckId)
            GLib.source_remove(this._releaseCheckId);
        this._releaseCheckId = 0;

        this._dock = this._dash = this._settings = null;
        this._onDestroy();
    }
}
