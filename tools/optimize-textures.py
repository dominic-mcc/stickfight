#!/usr/bin/env python3
"""
Source FBX embeds four separate 4096x4096 PNGs (~25MB). That is three texture
fetches and 64MB of VRAM for one character. Repack to two WebP files:

  player_basecolor.webp  sRGB   albedo
  player_normal.webp     linear tangent-space normal
  player_orm.webp        linear R=ao(1.0) G=roughness B=metalness

ORM packing is the glTF convention, so the runtime binds one texture to both
roughnessMap and metalnessMap and three.js samples the right channel.
"""
import sys, os
from PIL import Image

src, out = sys.argv[1], sys.argv[2]
SIZE = int(sys.argv[3]) if len(sys.argv) > 3 else 2048
os.makedirs(out, exist_ok=True)

def load(name):
    return Image.open(os.path.join(src, name))

base = load('texture_pbr_20250901.png').convert('RGB')
norm = load('texture_pbr_20250901_normal.png').convert('RGB')
rough = load('texture_pbr_20250901_roughness.png').convert('L')
metal = load('texture_pbr_20250901_metallic.png').convert('L')

R = (SIZE, SIZE)
base = base.resize(R, Image.LANCZOS)
norm = norm.resize(R, Image.LANCZOS)
rough = rough.resize(R, Image.LANCZOS)
metal = metal.resize(R, Image.LANCZOS)

ao = Image.new('L', R, 255)  # no baked AO in source; SSAO handles it at runtime
orm = Image.merge('RGB', (ao, rough, metal))

results = []
# Normals are the one map where lossy artifacts read as visible shading noise,
# so it gets a much higher quality floor than albedo.
for img, name, q in ((base, 'player_basecolor.webp', 90),
                     (norm, 'player_normal.webp', 97),
                     (orm,  'player_orm.webp', 92)):
    p = os.path.join(out, name)
    img.save(p, 'WEBP', quality=q, method=6)
    results.append((name, os.path.getsize(p)))

src_bytes = sum(os.path.getsize(os.path.join(src, f))
                for f in os.listdir(src) if f.endswith('.png'))
tot = sum(b for _, b in results)
for n, b in results:
    print(f'  {n:26s} {b/1024:8.1f} KB')
print(f'  {"TOTAL":26s} {tot/1024:8.1f} KB   (from {src_bytes/1024/1024:.1f} MB PNG, '
      f'{src_bytes/tot:.1f}x smaller, 4 fetches -> 3)')
