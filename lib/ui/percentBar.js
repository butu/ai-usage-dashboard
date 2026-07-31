// Cairo-drawn progress bar: smooth, thin, pill-shaped fill used for each
// usage window. Extracted unchanged from extension.js as a focused UI
// drawing module. Model computations (colour/threshold) stay in
// lib/model/percent.js; this module only owns the St.DrawingArea + Cairo
// drawing geometry. Stateless: every call returns a fresh actor that the
// caller attaches (and that the owning indicator/manager destroys).
import St from 'gi://St';
import Clutter from 'gi://Clutter';

import {percentColorHex} from '../model/percent.js';

// Fixed progress-bar geometry. GNOME Shell 46 allocates an x-expanding
// St.DrawingArea at ~1px in this popup layout, so use an explicit width.
const BAR_WIDTH = 250;
const BAR_HEIGHT = 8;

// "#rrggbb" -> [r, g, b, 1] with each component in 0..1, for use with
// Cairo's setSourceRGBA(). Falls back to opaque white on malformed input.
function hexToRgba(hex) {
    const match = /^#([0-9a-fA-F]{6})$/.exec(hex);

    if (!match)
        return [1, 1, 1, 1];

    const int = parseInt(match[1], 16);

    return [
        ((int >> 16) & 0xff) / 255,
        ((int >> 8) & 0xff) / 255,
        (int & 0xff) / 255,
        1,
    ];
}

// Draws a filled rounded-rectangle ("pill") of the given colour into the
// Cairo context cr, at (x, y) with the given width/height/corner radius.
// rgba is [r, g, b, a] with components in 0..1.
function drawPillRect(cr, x, y, width, height, radius, rgba) {
    const r = Math.max(0, Math.min(radius, height / 2, width / 2));

    cr.newSubPath();
    cr.arc(x + width - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + width - r, y + height - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + height - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2);
    cr.closePath();

    const [red, green, blue, alpha] = rgba;
    cr.setSourceRGBA(red, green, blue, alpha);
    cr.fill();
}

// Smooth, thin, pill-shaped progress bar drawn with St.DrawingArea +
// Cairo. Chosen over CSS-styled actors because St's width/height CSS
// handling on plain actors is unreliable for this kind of precise,
// sub-pixel-accurate fill; Cairo gives full control instead. Height is
// fixed via set_size(). A fixed width is intentional: x_expand gives
// St.DrawingArea only ~1px in this GNOME Shell 46 popup layout.
export function createPercentBar(percent) {
    const safePercent = typeof percent === 'number' && Number.isFinite(percent)
        ? Math.max(0, Math.min(100, percent)) : 0;

    const colorHex = percentColorHex(percent);

    const area = new St.DrawingArea({
        style_class: 'ai-usage-bar',
        x_expand: false,
        y_align: Clutter.ActorAlign.CENTER,
    });

    area.set_size(BAR_WIDTH, BAR_HEIGHT);

    area.connect('repaint', () => {
        // The actor has an explicit size, so these values are stable and
        // every window uses exactly the same visual scale.
        const width = area.get_width();
        const height = area.get_height();

        if (width <= 0 || height <= 0)
            return;

        const cr = area.get_context();
        const radius = height / 2;

        drawPillRect(cr, 0, 0, width, height, radius, [1, 1, 1, 0.22]);

        const fillWidth = (safePercent / 100) * width;

        if (fillWidth > 0) {
            const fillRadius = Math.min(radius, fillWidth / 2);
            drawPillRect(cr, 0, 0, fillWidth, height, fillRadius,
                hexToRgba(colorHex));
        }

        cr.$dispose();
    });

    return area;
}
