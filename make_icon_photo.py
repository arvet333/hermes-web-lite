"""Иконки из присланной картинки (мраморная голова на сиреневом).
Нужен только файл-источник: python3 make_icon_photo.py <путь>
"""
import sys
from PIL import Image, ImageEnhance

SRC = sys.argv[1] if len(sys.argv) > 1 else \
    "/root/.hermes/cache/documents/native-inputs/7bc0f4aaf3bb6c1ca1c6642a2247539fa6801d686fdc442ac09627fcbabc275a/img_9d2944055ed5.jpeg"
OUT = "/root/hermes-lite/client"

im = Image.open(SRC).convert("RGB")
w, h = im.size
side = min(w, h)
# лёгкий зум: подрезаем по 5% с каждой стороны, чтобы голова заняла больше иконки
crop = 0.90
cw = int(side * crop)
x0 = (w - cw) // 2
y0 = (h - cw) // 2
im = im.crop((x0, y0, x0 + cw, y0 + cw))

master = im.resize((1024, 1024), Image.LANCZOS)
# чуть больше контраста и насыщенности — на маленькой иконке иначе «мыльно»
master = ImageEnhance.Contrast(master).enhance(1.06)
master = ImageEnhance.Color(master).enhance(1.10)

master.save(f"{OUT}/icon-512.png", "PNG", optimize=True)
master.resize((512, 512), Image.LANCZOS).save(f"{OUT}/icon-512.png", "PNG", optimize=True)
master.resize((192, 192), Image.LANCZOS).save(f"{OUT}/icon-192.png", "PNG", optimize=True)
master.resize((180, 180), Image.LANCZOS).save(f"{OUT}/icon-180.png", "PNG", optimize=True)
master.resize((32, 32), Image.LANCZOS).save(f"{OUT}/favicon-32.png", "PNG", optimize=True)
master.resize((64, 64), Image.LANCZOS).save(f"{OUT}/favicon.ico", sizes=[(16, 16), (32, 32), (48, 48), (64, 64)])
print("ok")
