// SPDX-License-Identifier: GPL-2.0-or-later
//
// Dock Magnifier: macOS-style hover magnification for Ubuntu Dock / Dash to Dock.
//
// Icons are only scaled (and, with "spread", moved along the dock) with Clutter
// transforms. Transforms never change an actor's allocation, so the dock keeps
// its size, the space it reserves stays the same and windows keep their width.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const DOCK_UUIDS = ['dash-to-dock@micxgx.gmail.com', 'ubuntu-dock@ubuntu.com'];
const SMOOTHING_MS = 45;     // how quickly icons follow the pointer
const SETTLE = 0.001;

/* Where each icon grows from: the screen edge the dock is attached to. */
const PIVOTS = {
    [St.Side.LEFT]: [0, 0.5],
    [St.Side.RIGHT]: [1, 0.5],
    [St.Side.TOP]: [0.5, 0],
    [St.Side.BOTTOM]: [0.5, 1],
};

/*
 * The dock's scroll view tells GNOME it only covers the dock's own box, so
 * anything drawn past that edge would be skipped on redraw. While icons are
 * big, this effect widens the area GNOME redraws for it (not the dock's size).
 */
const GrowPaintArea = GObject.registerClass(
class GrowPaintArea extends Clutter.Effect {
    _init(side) {
        super._init({name: 'dock-magnifier-grow'});
        this._side = side;
        this.out = 0;      // past the dock's open edge
        this.along = 0;    // past both ends of the dock
    }

    vfunc_modify_paint_volume(volume) {
        const o = volume.get_origin();
        let w = volume.get_width();
        let h = volume.get_height();
        switch (this._side) {
        case St.Side.LEFT: w += this.out; break;
        case St.Side.RIGHT: o.x -= this.out; w += this.out; break;
        case St.Side.TOP: h += this.out; break;
        case St.Side.BOTTOM: o.y -= this.out; h += this.out; break;
        }
        if (this._side === St.Side.LEFT || this._side === St.Side.RIGHT) {
            o.y -= this.along;
            h += 2 * this.along;
        } else {
            o.x -= this.along;
            w += 2 * this.along;
        }
        volume.set_origin(o);
        volume.set_width(w);
        volume.set_height(h);
        return true;
    }
});

/*
 * The scroll view also only reacts to the pointer inside its own box, so the
 * part of a big icon that sticks out past the dock would let clicks fall
 * through to the window behind it. This invisible layer sits just under the
 * dock and catches the pointer only where a big icon is drawn.
 */
const OverflowCatcher = GObject.registerClass(
class OverflowCatcher extends Clutter.Actor {
    _init() {
        super._init({reactive: true, name: 'dock-magnifier-overflow'});
        this.rects = [];   // [{x1, y1, x2, y2, actor}] in stage coordinates, topmost last
    }

    vfunc_pick(context) {
        const [ox, oy] = [this.x, this.y];
        for (const r of this.rects) {
            this.pick_box(context, new Clutter.ActorBox({
                x1: r.x1 - ox, y1: r.y1 - oy, x2: r.x2 - ox, y2: r.y2 - oy,
            }));
        }
    }

    iconAt(x, y) {
        for (let i = this.rects.length - 1; i >= 0; i--) {
            const r = this.rects[i];
            if (x >= r.x1 && x < r.x2 && y >= r.y1 && y < r.y2)
                return r.actor;
        }
        return null;
    }
});

class DockHook {
    constructor(dock, settings) {
        this._dock = dock;
        this._settings = settings;
        this._side = dock.position ?? dock._position ?? St.Side.LEFT;
        this._vertical = this._side === St.Side.LEFT || this._side === St.Side.RIGHT;
        this._pointer = null;          // pointer position along the dock, or null
        this._states = new Map();      // icon actor -> {item, k, target, shift, size}
        this._order = [];
        this._timeline = null;
        this._last = 0;
        this._unclipped = false;
        this._signals = [];
        this._sharp = new Map();       // St.Icon -> high-resolution image swapped in

        this._catcher = new OverflowCatcher();
        this._catcher.connect('motion-event', (_a, e) => this._onCatcherMotion(e));
        this._catcher.connect('leave-event', () => this._queueReleaseCheck());
        this._catcher.connect('button-press-event', (_a, e) => this._onCatcherPress(e));
        this._catcher.connect('button-release-event', (_a, e) => this._onCatcherRelease(e));
        this._catcher.connect('scroll-event', () => Clutter.EVENT_STOP);

        const box = dock._box;
        this._on(box, 'captured-event', (_a, event) => this._onEvent(event));
        this._on(box, 'notify::hover', () => {
            if (!box.hover)
                this._queueReleaseCheck();
        });
        // By the time the dock reports it is going away, most of its parts are
        // already gone, so there is nothing of it left to restore.
        this._on(dock, 'destroy', () => this.destroy(true));
        this._on(settings, 'changed', () => {
            this._sizeGrowArea();
            this._retarget();
        });
    }

    get dock() {
        return this._dock;
    }

    _on(obj, signal, fn) {
        this._signals.push([obj, obj.connect(signal, fn)]);
    }

    _setPointer(x, y) {
        this._pointer = this._vertical ? y : x;
        this._retarget();
    }

    _onEvent(event) {
        const type = event.type();
        if (type === Clutter.EventType.MOTION || type === Clutter.EventType.ENTER)
            this._setPointer(...event.get_coords());
        return Clutter.EVENT_PROPAGATE;
    }

    /* ---- the part of big icons outside the dock ---- */

    _onCatcherMotion(event) {
        const [x, y] = event.get_coords();
        this._setPointer(x, y);
        this._hoverIcon(this._catcher.iconAt(x, y));
        return Clutter.EVENT_STOP;
    }

    _hoverIcon(actor) {
        if (this._hovered === actor)
            return;
        const old = this._hovered;
        this._hovered = actor;
        if (old && !old._dmDestroyed)
            old.sync_hover();
        if (actor)
            actor.hover = true;   // shows the dock's own name label and highlight
    }

    _onCatcherPress(event) {
        const [x, y] = event.get_coords();
        this._pressed = this._catcher.iconAt(x, y);
        return Clutter.EVENT_STOP;
    }

    _onCatcherRelease(event) {
        const [x, y] = event.get_coords();
        const actor = this._catcher.iconAt(x, y);
        const pressed = this._pressed;
        this._pressed = null;
        if (!actor || actor !== pressed)
            return Clutter.EVENT_STOP;
        const button = event.get_button();
        if (button === Clutter.BUTTON_SECONDARY && actor.popupMenu)
            actor.popupMenu();
        else if (actor.toggle_mode)
            actor.checked = !actor.checked;          // Show Apps
        else
            actor.emit('clicked', button);           // app icons: launch / focus
        return Clutter.EVENT_STOP;
    }

    /* Leaving the dock onto a big icon's outer part is not leaving. */
    _queueReleaseCheck() {
        if (this._releaseCheckId || this._destroyed)
            return;
        this._releaseCheckId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._releaseCheckId = 0;
            const [x, y] = global.get_pointer();
            const onIcon = this._catcher.get_parent() && this._catcher.iconAt(x, y);
            if (!this._dock._box.hover && !onIcon) {
                this._hoverIcon(null);
                this._release();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _release() {
        this._pointer = null;
        this._retarget();
    }

    /* ---- magnification ---- */

    /* The dock's icons in order along its axis, Show Apps included. */
    _items() {
        const dash = this._dock.dash;
        if (!dash?._box)
            return [];
        // separators have no child: they never grow, but slide along in "spread"
        const items = dash._box.get_children()
            .filter(item => item.visible && item.mapped);
        const showApps = dash._showAppsIcon;
        if (showApps?.child && showApps.visible && showApps.mapped)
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
            this._states.set(actor, st);
            const [px, py] = PIVOTS[this._side];
            actor.set_pivot_point(px, py);
            st.destroyId = actor.connect('destroy', () => {
                actor._dmDestroyed = true;
                this._states.delete(actor);
                if (this._hovered === actor)
                    this._hovered = null;
            });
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
            const d = Math.abs(this._pointer - along);
            st.target = d < range
                ? 1 + (mag - 1) * (Math.cos(Math.PI * d / range) + 1) / 2
                : 1;
            if (st.target > 1)
                this._sharpen(actor, mag);
        }
        // icons that left the dock go back to normal
        const live = new Set(items.map(i => i.actor));
        for (const [actor, st] of this._states) {
            if (!live.has(actor))
                st.target = 1;
        }
        this._start();
    }

    /* ---- sharp icons ----
     * A magnified icon would otherwise be its normal-size image stretched, which
     * looks blurry. While icons are big, draw them from an image rendered at the
     * magnified size instead; the icon's size and layout stay exactly the same.
     */

    _sharpen(actor, mag) {
        for (const icon of this._iconsIn(actor)) {
            const old = this._sharp.get(icon);
            if (old && old.mag >= mag)
                continue;
            if (old)
                this._unsharpenIcon(icon);
            try {
                this._sharpenIcon(icon, mag);
            } catch (e) {
                console.error('[dock-magnifier] sharp icon', e);
            }
        }
    }

    _iconsIn(actor) {
        const found = [];
        const walk = a => {
            for (const c of a.get_children()) {
                if (c instanceof St.Icon)
                    found.push(c);
                else
                    walk(c);
            }
        };
        walk(actor);
        return found;
    }

    _sharpenIcon(icon, mag) {
        const inner = icon.get_first_child();
        if (!inner || !icon.gicon || !icon.mapped)
            return;
        const paint = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const base = icon.icon_size > 0 ? icon.icon_size : Math.round(inner.width / paint);
        const [size, scale] = this._bestSource(icon.gicon, base,
            Math.ceil(base * paint * icon.get_resource_scale() * mag), paint);
        const hi = St.TextureCache.get_default().load_gicon(
            icon.get_theme_node(), icon.gicon, size, paint, scale);
        const rec = {
            inner, hi, mag,
            orig: inner.get_content(),
            fixed: inner.natural_width_set,
            size: inner.get_size(),
            mode: inner.request_mode,
            content: null,
        };
        this._sharp.set(icon, rec);
        rec.iconDestroyId = icon.connect('destroy', () => {
            rec.gone = true;
            this._unsharpenIcon(icon);
        });
        const swap = () => {
            const c = hi.get_content();
            if (!c || rec.content || rec.gone || icon.get_first_child() !== inner)
                return;
            rec.content = c;
            // same on-screen size, more pixels: size the holder ourselves
            // instead of letting it follow the image's own size
            inner.request_mode = Clutter.RequestMode.HEIGHT_FOR_WIDTH;
            inner.set_size(...rec.size);
            inner.set_content(c);
        };
        rec.hiId = hi.connect('notify::content', swap);
        swap();
    }

    /*
     * Pick the icon theme file to draw from: the smallest one that has at least
     * `target` pixels, so nothing gets stretched. Asking for the icon's own
     * size at 2x can land on a smaller file (e.g. 32x32@2x instead of
     * 48x48@2x), so try the theme's usual sizes and look at what each gives.
     * Returns [size, scale] for St.TextureCache.load_gicon.
     */
    _bestSource(gicon, base, target, paint) {
        const fallback = [base, Math.max(1, target / (base * paint))];
        let best = null;
        try {
            this._iconTheme ??= new St.IconTheme();
            for (const size of new Set([base, 32, 48, 64, 96, 128, 256])) {
                for (const scale of [1, 2, 3]) {
                    const info = this._iconTheme.lookup_by_gicon_for_scale(gicon, size, scale, 0);
                    if (!info)
                        continue;
                    if ((info.get_filename() ?? '').endsWith('.svg'))
                        return fallback;   // vector: sharp at any size
                    const px = info.get_base_size() * info.get_base_scale();
                    const req = size * scale * paint;
                    const c = {size, scale, px, off: Math.abs(req - px)};
                    const better = !best ||
                        (px >= target && (best.px < target || px < best.px ||
                            (px === best.px && c.off < best.off))) ||
                        (px < target && best.px < target && px > best.px);
                    if (better)
                        best = c;
                }
            }
        } catch (e) {
            console.error('[dock-magnifier] icon lookup', e);
        }
        return best ? [best.size, best.scale] : fallback;
    }

    _unsharpenIcon(icon) {
        const rec = this._sharp.get(icon);
        if (!rec)
            return;
        this._sharp.delete(icon);
        rec.hi.disconnect(rec.hiId);
        if (!rec.gone) {
            icon.disconnect(rec.iconDestroyId);
            if (rec.content && icon.get_first_child() === rec.inner &&
                rec.inner.get_content() === rec.content) {
                rec.inner.set_content(rec.orig);
                rec.inner.request_mode = rec.mode;
                if (rec.fixed)
                    rec.inner.set_size(...rec.size);
                else
                    rec.inner.set_size(-1, -1);
            }
        }
        rec.hi.destroy();
    }

    _start() {
        if (!this._timeline) {
            this._timeline = new Clutter.Timeline({
                actor: this._dock,
                duration: 1000,
                repeat_count: -1,
            });
            this._timeline.connect('new-frame', () => this._step());
        }
        if ([...this._states.values()].some(st => st.target !== 1))
            this._unclip();
        if (!this._timeline.is_playing()) {
            this._last = 0;
            this._timeline.start();
        }
    }

    _step() {
        const now = GLib.get_monotonic_time() / 1000;
        const dt = this._last ? Math.min(64, now - this._last) : 16;
        this._last = now;
        const animate = St.Settings.get().enable_animations;
        const a = animate ? 1 - Math.exp(-dt / SMOOTHING_MS) : 1;
        const spread = this._settings.get_boolean('spread');

        let moving = false;
        for (const st of this._states.values()) {
            st.k += (st.target - st.k) * a;
            if (Math.abs(st.target - st.k) < SETTLE)
                st.k = st.target;
            else
                moving = true;
        }

        // Optional: slide neighbours along the dock so big icons don't overlap.
        // Still transforms only, so the dock's size is untouched.
        const order = this._order.filter(o => this._states.has(o.actor));
        let extra = 0;
        if (spread) {
            for (const o of order)
                extra += o.size * (this._states.get(o.actor).k - 1);
        }
        let acc = -extra / 2;
        for (const o of order) {
            const st = this._states.get(o.actor);
            const e = spread ? o.size * (st.k - 1) : 0;
            st.shift = acc + e / 2;
            acc += e;
        }

        for (const [actor, st] of this._states)
            this._apply(actor, st);

        // where the big icons are drawn, for the overflow layer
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
        const shift = st.shift;
        if (this._vertical)
            actor.translation_y = shift;
        else
            actor.translation_x = shift;

        // Keep the app name label next to the grown icon instead of under it.
        const label = st.item !== actor ? st.item?.label : null;
        if (!label)
            return;
        const grow = (st.k - 1) * (this._vertical ? actor.width : actor.height);
        const out = this._side === St.Side.LEFT || this._side === St.Side.TOP ? grow : -grow;
        if (this._vertical) {
            label.translation_x = out;
            label.translation_y = shift;
        } else {
            label.translation_y = out;
            label.translation_x = shift;
        }
    }

    /* The dock crops its contents to its own box; lift that while icons are big. */
    _unclip() {
        if (this._unclipped)
            return;
        this._unclipped = true;

        const content = this._dock._slider?.child;
        if (content) {
            this._clipped = content;
            content.remove_clip();
            this._clipId = content.connect('notify::has-clip', () => {
                if (this._unclipped && content.has_clip)
                    content.remove_clip();
            });
        }
        const viewport = this._dock.dash?._boxContainer;
        if (viewport && 'clip_to_view' in viewport) {
            this._viewport = viewport;
            this._viewportClip = viewport.clip_to_view;
            viewport.clip_to_view = false;
        }
        const scroll = this._dock.dash?._scrollView;
        if (scroll) {
            this._scroll = scroll;
            // The edge-fade effect draws the icons into a buffer the size of
            // the dock, which would crop the big icons. Pause it meanwhile.
            this._fades = scroll.get_effects()
                .filter(e => e instanceof St.ScrollViewFade && e.enabled);
            this._fades.forEach(e => (e.enabled = false));
            this._grow = new GrowPaintArea(this._side);
            scroll.add_effect(this._grow);
        }
        this._sizeGrowArea();

        const parent = this._dock.get_parent();
        if (parent && !this._catcher.get_parent())
            parent.insert_child_below(this._catcher, this._dock);
    }

    _sizeGrowArea() {
        if (!this._unclipped)
            return;
        const mag = this._settings.get_double('magnification');
        const reach = this._settings.get_double('reach');
        const size = Math.max(64, ...[...this._states.values()].map(st => st.size || 0));
        const out = Math.ceil(size * (mag - 1)) + 16;
        const along = Math.ceil(size * (mag - 1) * (reach + 1)) + 16;
        if (this._grow) {
            this._grow.out = out;
            this._grow.along = along;
            this._scroll?.queue_redraw();
        }
        // the overflow layer covers the dock plus everywhere a big icon can reach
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
        this._catcher.rects = [];
        this._catcher.get_parent()?.remove_child(this._catcher);
        if (this._clipped) {
            this._clipped.disconnect(this._clipId);
            this._clipped.get_parent()?.queue_relayout();   // the dock puts its crop back
            this._clipped = null;
        }
        if (this._viewport) {
            this._viewport.clip_to_view = this._viewportClip;
            this._viewport = null;
        }
        if (this._scroll) {
            if (this._grow)
                this._scroll.remove_effect(this._grow);
            this._fades?.forEach(e => (e.enabled = true));
            this._scroll = this._grow = this._fades = null;
        }
    }

    /* Everything back to exactly how the dock left it. */
    _reset() {
        this._hoverIcon(null);
        for (const [actor, st] of this._states) {
            st.k = st.target = 1;
            st.shift = 0;
            actor.set_scale(1, 1);
            actor.translation_x = actor.translation_y = 0;
            if (st.item !== actor && st.item?.label)
                st.item.label.translation_x = st.item.label.translation_y = 0;
            actor.disconnect(st.destroyId);
        }
        this._states.clear();
        for (const icon of [...this._sharp.keys()])
            this._unsharpenIcon(icon);
        this._reclip();
    }

    /* The dock is being destroyed: let go of it without touching any of its parts. */
    _forget() {
        this._hovered = null;
        this._states.clear();
        for (const rec of this._sharp.values())
            rec.hi.destroy();
        this._sharp.clear();
        this._catcher.rects = [];
        this._clipped = this._viewport = this._scroll = this._grow = this._fades = null;
    }

    destroy(dockGone = false) {
        if (this._destroyed)
            return;
        this._destroyed = true;
        for (const [obj, id] of this._signals) {
            try {
                obj.disconnect(id);
            } catch {}
        }
        this._signals = [];
        if (this._releaseCheckId)
            GLib.source_remove(this._releaseCheckId);
        this._releaseCheckId = 0;
        this._timeline?.stop();
        this._timeline = null;
        try {
            if (dockGone)
                this._forget();
            else
                this._reset();
        } catch (e) {
            console.error('[dock-magnifier]', e);
        }
        this._catcher.destroy();
        this.onDestroy?.();
    }
}

export default class DockMagnifierExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._hooks = new Map();
        this._extId = Main.extensionManager.connect('extension-state-changed',
            (_m, ext) => {
                if (DOCK_UUIDS.includes(ext.uuid))
                    this._queueScan();
            });
        // The dock extension adds a dock to the shell's top-level group for
        // each monitor, and replaces them when monitors or its settings change.
        // A dock that goes away lets its hook know by itself.
        this._uiGroupId = Main.uiGroup.connect('child-added', (_group, actor) => {
            if (!(actor instanceof OverflowCatcher))
                this._queueScan();
        });
        this._queueScan();
    }

    disable() {
        Main.extensionManager.disconnect(this._extId);
        Main.uiGroup.disconnect(this._uiGroupId);
        this._uiGroupId = 0;
        if (this._scanId)
            GLib.source_remove(this._scanId);
        this._scanId = 0;
        for (const hook of this._hooks.values())
            hook.destroy();
        this._hooks = null;
        this._settings = null;
    }

    _queueScan() {
        if (this._scanId)
            return;
        this._scanId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._scanId = 0;
            try {
                this._scan();
            } catch (e) {
                console.error('[dock-magnifier]', e);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _scan() {
        const docks = Main.uiGroup.get_children()
            .filter(a => a.dash?._box && a._box && a._slider);

        for (const [dock, hook] of this._hooks) {
            if (!docks.includes(dock))
                hook.destroy();
        }
        for (const dock of docks) {
            if (this._hooks.has(dock))
                continue;
            const hook = new DockHook(dock, this._settings);
            hook.onDestroy = () => this._hooks?.delete(dock);
            this._hooks.set(dock, hook);
        }
    }
}
