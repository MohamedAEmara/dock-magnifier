// SPDX-License-Identifier: GPL-2.0-or-later

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class DockMagnifierPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage();
        const group = new Adw.PreferencesGroup({
            title: 'Magnification',
            description: 'Changes apply right away. The dock never gets wider, so windows keep their size.',
        });

        const mag = Adw.SpinRow.new_with_range(1.0, 3.0, 0.1);
        mag.set({
            title: 'Size under the pointer',
            subtitle: 'Times the normal icon size',
            digits: 1,
        });
        settings.bind('magnification', mag, 'value', Gio.SettingsBindFlags.DEFAULT);

        const reach = Adw.SpinRow.new_with_range(1.0, 5.0, 0.5);
        reach.set({
            title: 'Reach',
            subtitle: 'How many icons on each side grow along with it',
            digits: 1,
        });
        settings.bind('reach', reach, 'value', Gio.SettingsBindFlags.DEFAULT);

        const spread = new Adw.SwitchRow({
            title: 'Neighbours slide aside',
            subtitle: 'Off keeps every icon in place, so big icons overlap a little. On moves neighbours along the dock instead.',
        });
        settings.bind('spread', spread, 'active', Gio.SettingsBindFlags.DEFAULT);

        group.add(mag);
        group.add(reach);
        group.add(spread);
        page.add(group);
        window.add(page);
    }
}
