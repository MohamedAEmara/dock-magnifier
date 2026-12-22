# Dock Magnifier

A GNOME Shell extension that magnifies the icons of Ubuntu Dock or Dash to Dock as you point at them, like the macOS dock.

![The dock with the Calculator icon magnified](screenshot.png)

- **Icons grow in place.** The dock doesn't get wider and the space it reserves on screen stays the same, so open windows keep their size.
- **Icons stay sharp.** While an icon is big, it is drawn from a larger image in your icon theme instead of being stretched.
- **The big icons work like normal ones.** You can click or right-click the part of a big icon that sticks out past the dock.

## Requirements

- GNOME Shell 50 (for example Ubuntu 26.04)
- Ubuntu Dock or Dash to Dock

## Install

From [extensions.gnome.org](https://extensions.gnome.org), or from a zip file:

```bash
gnome-extensions install --force dock-magnifier@mohamedaemara.github.io.shell-extension.zip
```

Then log out and back in, and turn on **Dock Magnifier** in the Extensions app.

## Settings

Open them from the gear button in the Extensions app. Changes apply right away.

| Setting | What it does | Default |
| --- | --- | --- |
| Size under the pointer | How big the icon under the pointer gets, in times its normal size (1 to 3) | 1.7 |
| Reach | How many icons on each side grow along with it (1 to 5) | 2 |
| Neighbours slide aside | Off: every icon stays in place and big icons overlap a little. On: neighbours move along the dock to make room | Off |

## How it works

The extension only scales and moves the dock's icons with Clutter transforms. Transforms don't change how much room an actor takes up, so the dock's size and the work area never change.

The dock crops its contents to its own box. While icons are big, the extension lifts that crop and pauses the dock's edge-fade effect. It also places an invisible layer just under the dock, so the pointer still reaches the parts of big icons that stick out. Everything is put back as soon as the pointer leaves the dock.

## Build the zip

```bash
gnome-extensions pack --force \
  --schema=schemas/org.gnome.shell.extensions.dock-magnifier.gschema.xml \
  --extra-source=LICENSE --extra-source=actors.js \
  --extra-source=dockHook.js --extra-source=sharpIcons.js
```

## Licence

GPL-2.0-or-later. See [LICENSE](LICENSE).
