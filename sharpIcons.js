// SPDX-License-Identifier: GPL-2.0-or-later

import Clutter from 'gi://Clutter';
import St from 'gi://St';

const THEME_SIZES = [32, 48, 64, 96, 128, 256];

function iconsIn(actor) {
    const icons = [];
    for (const child of actor.get_children()) {
        if (child instanceof St.Icon)
            icons.push(child);
        else
            icons.push(...iconsIn(child));
    }
    return icons;
}

/*
 * A magnified icon would otherwise be its normal-size image stretched, which
 * looks blurry. While icons are big, they are drawn from an image loaded at
 * the magnified size instead; each icon keeps its size and layout.
 */
export class SharpIcons {
    constructor() {
        this._iconTheme = new St.IconTheme();
        this._records = new Map();   // St.Icon -> the larger image swapped in
    }

    /* Draws the icons inside `actor` sharp enough for `mag` times their size. */
    sharpen(actor, mag) {
        for (const icon of iconsIn(actor)) {
            const rec = this._records.get(icon);
            if (rec && rec.mag >= mag)
                continue;
            if (rec)
                this._restore(icon);
            this._swapIn(icon, mag);
        }
    }

    /* Puts every icon's own image back. */
    restoreAll() {
        for (const icon of [...this._records.keys()])
            this._restore(icon);
    }

    /* With iconsGone, the icons are being destroyed and are left untouched. */
    destroy(iconsGone = false) {
        for (const icon of [...this._records.keys()]) {
            if (iconsGone)
                this._drop(icon);
            else
                this._restore(icon);
        }
        this._records = null;
        this._iconTheme = null;
    }

    _swapIn(icon, mag) {
        const inner = icon.get_first_child();
        if (!inner || !icon.gicon || !icon.mapped)
            return;

        const paint = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const base = icon.icon_size > 0 ? icon.icon_size : Math.round(inner.width / paint);
        const target = Math.ceil(base * paint * icon.get_resource_scale() * mag);
        const [size, scale] = this._bestSource(icon.gicon, base, target, paint);
        const hi = St.TextureCache.get_default().load_gicon(
            icon.get_theme_node(), icon.gicon, size, paint, scale);

        const rec = {
            inner,
            hi,
            mag,
            orig: inner.get_content(),
            fixedSize: inner.natural_width_set,
            size: inner.get_size(),
            mode: inner.request_mode,
            content: null,
        };
        this._records.set(icon, rec);
        rec.iconDestroyId = icon.connect('destroy', () => this._drop(icon));
        rec.hiId = hi.connect('notify::content', () => this._swap(icon, rec));
        this._swap(icon, rec);
    }

    /* Shows the larger image once it has loaded. */
    _swap(icon, rec) {
        const content = rec.hi.get_content();
        if (!content || rec.content || icon.get_first_child() !== rec.inner)
            return;
        rec.content = content;
        // Same size on screen, more pixels: the holder keeps its size instead
        // of taking the size of its new image.
        rec.inner.request_mode = Clutter.RequestMode.HEIGHT_FOR_WIDTH;
        rec.inner.set_size(...rec.size);
        rec.inner.set_content(content);
    }

    _restore(icon) {
        const rec = this._records.get(icon);
        icon.disconnect(rec.iconDestroyId);
        if (rec.content && icon.get_first_child() === rec.inner &&
            rec.inner.get_content() === rec.content) {
            rec.inner.set_content(rec.orig);
            rec.inner.request_mode = rec.mode;
            if (rec.fixedSize)
                rec.inner.set_size(...rec.size);
            else
                rec.inner.set_size(-1, -1);
        }
        this._drop(icon);
    }

    _drop(icon) {
        const rec = this._records.get(icon);
        rec.hi.disconnect(rec.hiId);
        rec.hi.destroy();
        this._records.delete(icon);
    }

    /*
     * Picks the theme file to draw from: the smallest one with at least
     * `target` pixels, so nothing gets stretched. Asking for the icon's own
     * size at 2x can land on a smaller file (32x32@2x instead of 48x48@2x),
     * so this tries the theme's usual sizes and compares what each gives.
     * Returns [size, scale] for St.TextureCache.load_gicon().
     */
    _bestSource(gicon, base, target, paint) {
        const fallback = [base, Math.max(1, target / (base * paint))];
        let best = null;
        for (const size of new Set([base, ...THEME_SIZES])) {
            for (const scale of [1, 2, 3]) {
                const info = this._iconTheme.lookup_by_gicon_for_scale(gicon, size, scale, 0);
                if (!info)
                    continue;
                if (info.get_filename()?.endsWith('.svg'))
                    return fallback;   // vector images are sharp at any size

                const pixels = info.get_base_size() * info.get_base_scale();
                const miss = Math.abs(size * scale * paint - pixels);
                const better = !best ||
                    (pixels >= target && (best.pixels < target || pixels < best.pixels ||
                        (pixels === best.pixels && miss < best.miss))) ||
                    (pixels < target && best.pixels < target && pixels > best.pixels);
                if (better)
                    best = {size, scale, pixels, miss};
            }
        }
        return best ? [best.size, best.scale] : fallback;
    }
}
