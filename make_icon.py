"""Иконки клиента: тёмная плитка, геометрическая H со скруглёнными концами."""
import os
from PIL import Image, ImageDraw, ImageFilter

S = 1024
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "client")

def base():
    img = Image.new("RGB", (S, S))
    d = ImageDraw.Draw(img)
    for y in range(S):
        t = y / S
        d.line([(0, y), (S, y)], fill=(int(17 + 7 * t), int(21 + 9 * t), int(30 + 16 * t)))
    glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    r = S * 0.62
    gd.ellipse([S / 2 - r, S / 2 - r * 1.05, S / 2 + r, S / 2 + r * 0.75], fill=(34, 92, 200, 165))
    glow = glow.filter(ImageFilter.GaussianBlur(S * 0.12))
    return Image.alpha_composite(img.convert("RGBA"), glow)

img = base()
d = ImageDraw.Draw(img)

# геометрия знака
stem_w = int(S * 0.135)          # толщина стоек
gap = int(S * 0.205)             # половина расстояния между центрами стоек
top = int(S * 0.285)
bot = int(S * 0.715)
r = stem_w // 2
cx = S // 2

white = (247, 249, 255, 255)
accent = (86, 148, 255, 255)

mid = (top + bot) // 2

def capsule(x0, y0, x1, y1, fill):
    d.rounded_rectangle([x0, y0, x1, y1], radius=min((x1 - x0), (y1 - y0)) // 2, fill=fill)

# тень знака
shadow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
sd = ImageDraw.Draw(shadow)
for sx in (-gap, gap):
    sd.rounded_rectangle([cx + sx - stem_w // 2, top + S * 0.012, cx + sx + stem_w // 2, bot + S * 0.012],
                         radius=r, fill=(3, 7, 18, 170))
sd.rounded_rectangle([cx - gap, mid - stem_w // 2 + S * 0.012, cx + gap, mid + stem_w // 2 + S * 0.012],
                     radius=r, fill=(3, 7, 18, 170))
shadow = shadow.filter(ImageFilter.GaussianBlur(S * 0.016))
img = Image.alpha_composite(img, shadow)
d = ImageDraw.Draw(img)

# перекладина под стойками: концы прячутся за ними, стык без зазора
capsule(cx - gap, mid - stem_w // 2, cx + gap, mid + stem_w // 2, accent)
# стойки
for sx in (-gap, gap):
    capsule(cx + sx - stem_w // 2, top, cx + sx + stem_w // 2, bot, white)

img = img.convert("RGB")
img.save(f"{OUT}/icon-512.png", "PNG", optimize=True)
for size, name in ((192, "icon-192.png"), (180, "icon-180.png"), (32, "favicon-32.png")):
    img.resize((size, size), Image.LANCZOS).save(f"{OUT}/{name}", "PNG", optimize=True)
img.resize((64, 64), Image.LANCZOS).save(f"{OUT}/favicon.ico", sizes=[(16, 16), (32, 32), (48, 48), (64, 64)])
print("ok")
