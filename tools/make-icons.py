#!/usr/bin/env python3
"""Generate the extension icon set (16/32/48/128) with PIL.

Glyph: dark rounded tile, three light "text" lines; the middle line is struck
through in red with a short green insertion tick after it — the redline.
Rendered at 512px and downscaled with Lanczos.
"""
from pathlib import Path

from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "extension" / "icons"
OUT.mkdir(parents=True, exist_ok=True)

S = 512
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

# tile
d.rounded_rectangle([8, 8, S - 8, S - 8], radius=104, fill=(20, 23, 29, 255),
                    outline=(30, 34, 48, 255), width=8)

line_h = 34
x0, x1 = 96, S - 96
text_grey = (137, 147, 167, 255)
dim_grey = (89, 99, 119, 255)

# top text line (untouched)
d.rounded_rectangle([x0, 128, x1, 128 + line_h], radius=line_h // 2, fill=text_grey)
# middle text line (deleted): dimmed, struck through in red
my = 239
d.rounded_rectangle([x0, my, x1 - 90, my + line_h], radius=line_h // 2, fill=dim_grey)
strike_y = my + line_h // 2
d.line([x0 - 20, strike_y + 10, x1 - 70, strike_y - 10], fill=(197, 34, 31, 255), width=26)
# insertion after the struck text (green)
d.rounded_rectangle([x1 - 62, my, x1, my + line_h], radius=line_h // 2, fill=(79, 191, 116, 255))
# bottom text line (untouched, shorter)
d.rounded_rectangle([x0, 350, x1 - 150, 350 + line_h], radius=line_h // 2, fill=text_grey)

for size in (16, 32, 48, 128):
    img.resize((size, size), Image.LANCZOS).save(OUT / f"icon{size}.png")
    print(f"wrote icons/icon{size}.png")
