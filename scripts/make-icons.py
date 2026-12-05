#!/usr/bin/env python3
"""Generate the Atomic Search favicon set (ico/png/apple-touch) from one
draw routine so every size stays pixel-consistent. Run once; outputs are
committed. Requires Pillow. CI installs pillow and runs this before the
smoke suite, so a fresh clone gets the same icons."""

import math
import os
from PIL import Image, ImageDraw

OUT = os.path.join(os.path.dirname(__file__), "..", "public")
S = 1024  # master canvas
BG = (15, 17, 23, 255)          # deep dark disc (matches --bg)
RED = (255, 77, 77)
ORANGE = (255, 122, 61)

def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))

def orbit_layer(angle_deg, width, alpha=235):
    """One elliptical orbit, drawn horizontally then rotated."""
    layer = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    cx, cy = S / 2, S / 2
    rx, ry = S * 0.36, S * 0.145
    pts = []
    for i in range(360):
        t = math.radians(i)
        pts.append((cx + rx * math.cos(t), cy + ry * math.sin(t)))
    col = lerp(RED, ORANGE, (angle_deg % 180) / 180.0)
    d.line(pts, fill=col + (alpha,), width=width, joint="curve")
    return layer.rotate(angle_deg, resample=Image.BICUBIC, center=(cx, cy))

def master():
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    # background disc (keeps the mark visible on light AND dark chrome)
    d.ellipse([S*0.03, S*0.03, S*0.97, S*0.97], fill=BG)
    d.ellipse([S*0.03, S*0.03, S*0.97, S*0.97],
              outline=(255, 255, 255, 26), width=int(S*0.012))
    w = int(S * 0.028)
    for ang in (0, 60, 120):
        img.alpha_composite(orbit_layer(ang, w))
    # nucleus with a vertical two-stop gradient
    nuc = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    nd = ImageDraw.Draw(nuc)
    r = S * 0.095
    cx, cy = S / 2, S / 2
    steps = 48
    for i in range(steps):
        t = i / (steps - 1)
        col = lerp(RED, ORANGE, t)
        y0 = cy - r + (2 * r) * (i / steps)
        y1 = cy - r + (2 * r) * ((i + 1) / steps)
        nd.rectangle([cx - r, y0, cx + r, y1], fill=col + (255,))
    mask = Image.new("L", (S, S), 0)
    md = ImageDraw.Draw(mask)
    md.ellipse([cx - r, cy - r, cx + r, cy + r], fill=255)
    img.paste(nuc, (0, 0), mask)
    return img

def main():
    m = master()
    os.makedirs(OUT, exist_ok=True)
    ico_sizes = [(16, 16), (32, 32), (48, 48), (64, 64)]
    m.resize((256, 256), Image.LANCZOS).save(
        os.path.join(OUT, "favicon.ico"), format="ICO", sizes=ico_sizes)
    for size, name in [(192, "icon-192.png"), (512, "icon-512.png"),
                       (180, "apple-touch-icon.png")]:
        m.resize((size, size), Image.LANCZOS).save(os.path.join(OUT, name))
    at_path = os.path.join(OUT, "apple-touch-icon.png")
    at = Image.new("RGB", (180, 180), BG[:3])
    src = Image.open(at_path)
    at.paste(src, (0, 0), src)
    at.save(at_path)
    print("icons written to", os.path.abspath(OUT))

if __name__ == "__main__":
    main()
