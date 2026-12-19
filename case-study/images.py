"""Turns the demo screenshots into the page's WebP files: python3 case-study/images.py
Needs `sh demo/demo.sh shots` first, and Pillow."""

from pathlib import Path

from PIL import Image

HERE = Path(__file__).parent
SOURCE = HERE.parent / "demo" / "data" / "screens"
TARGET = HERE / "screens"

# Details the text talks about: (screenshot, left, top, right, bottom) in source pixels.
DETAILS = {
    "detail-calculation": ("invoice-calculation", 500, 130, 2844, 1752),
    "detail-events": ("invoice-events", 1920, 0, 2880, 1146),
    "detail-verification": ("invoice-verification", 500, 130, 2844, 1268),
    "detail-payments": ("invoice-payment-recovered", 500, 130, 2844, 842),
    "detail-webhook": ("webhook-attempts", 500, 590, 2844, 1990),
}


def save(image: Image.Image, name: str) -> None:
    width = min(1920, image.width)
    size = (width, round(image.height * width / image.width))
    image.convert("RGB").resize(size, Image.Resampling.LANCZOS).save(
        TARGET / f"{name}.webp", quality=82, method=6
    )


TARGET.mkdir(exist_ok=True)
for path in sorted(SOURCE.glob("*.png")):
    save(Image.open(path), path.stem)
for name, (source, *box) in DETAILS.items():
    for theme in ("light", "dark"):
        save(Image.open(SOURCE / f"{source}-{theme}.png").crop(box), f"{name}-{theme}")
