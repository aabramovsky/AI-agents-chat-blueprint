# Agents Chat application icon

Selected by the owner on 2026-11-30: three agents connected as a triangle,
with a simpler three-node network at small sizes.

- `icon.svg`: original composition and blue tile, using Lucide's `bot` paths.
- `index.html` embeds the same three robot shapes for the themed sidebar. Keep the shapes in sync with `icon.svg`.
- `icon-small.svg`: three connected nodes, drawn for small sizes.
- `icon.ico`: 16, 20, 24, 32, 40, 48 px use the small design;
  64, 96, 128, 256 px use the three robots. Frames are PNG-compressed RGBA.

The stock reference image is not included. Lucide Bot source:
https://github.com/lucide-icons/lucide/blob/main/icons/bot.svg
Copyright (c) 2026 Lucide Icons and Contributors, ISC license;
the upstream license is preserved in `ICON-LICENSE.txt`.

The ICO is embedded both as a Windows icon resource (Explorer/taskbar)
and as a managed resource (window/tray). It is included in the native build
cache key, so replacing it rebuilds the executable. Keep all three assets
in sync when changing the design. Rasterize each SVG at the specified size
and pack the PNGs into a standard ICO directory; no rasterizer is needed
when running or installing the application.
