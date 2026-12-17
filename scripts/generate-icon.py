from pathlib import Path
from PIL import Image, ImageDraw

root = Path(__file__).resolve().parent.parent
build_dir = root / "build"
build_dir.mkdir(parents=True, exist_ok=True)

size = 512
img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
draw = ImageDraw.Draw(img)

# Rounded dark backdrop
pad = 24
radius = 112
draw.rounded_rectangle(
    [pad, pad, size - pad, size - pad],
    radius=radius,
    fill=(14, 17, 25, 255),
    outline=(48, 58, 82, 255),
    width=8,
)

# Subtle outer glow ring (blue -> amber segments)
cx, cy = size // 2, size // 2
r_outer = 166
draw.arc(
    [cx - r_outer, cy - r_outer, cx + r_outer, cy + r_outer],
    start=205,
    end=45,
    fill=(59, 130, 246, 255),
    width=18,
)
draw.arc(
    [cx - r_outer, cy - r_outer, cx + r_outer, cy + r_outer],
    start=55,
    end=195,
    fill=(245, 158, 11, 255),
    width=18,
)

# Dashed-like inner Live ring
r_mid = 124
for angle in range(0, 360, 24):
    draw.arc(
        [cx - r_mid, cy - r_mid, cx + r_mid, cy + r_mid],
        start=angle,
        end=angle + 12,
        fill=(148, 163, 184, 190),
        width=8,
    )

# Crisp center play triangle
play_pts = [
    (cx - 42, cy - 60),
    (cx - 42, cy + 60),
    (cx + 68, cy),
]
draw.polygon(play_pts, fill=(241, 245, 249, 255))

# Save 256px PNG & multi-resolution ICO for Windows
png_img = img.resize((256, 256), Image.Resampling.LANCZOS)
png_img.save(build_dir / "icon.png", format="PNG")
img.save(
    build_dir / "icon.ico",
    format="ICO",
    sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
)
print("Generated", build_dir / "icon.png", "and", build_dir / "icon.ico")
