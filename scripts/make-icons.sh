#!/bin/sh
# Makes the pictures of the server's icon in assets/icons from getclean's mark.
# The mark alone, for a light and for a dark background, is written here as SVG. The pictures in PNG and the favicon
# show the white mark on a black square at three quarters of its width, as the product's own site shows it.
# Run it after the mark changes: sh scripts/make-icons.sh. It needs rsvg-convert and Python with Pillow.
# The files it writes are kept in the repository, and scripts/derive.ts brings them into the code.
set -eu
cd "$(dirname "$0")/../assets/icons"
MARK='M22 0H178Q200 0 200 22V178Q200 200 178 200H22Q0 200 0 178V22Q0 0 22 0ZM178.2 100A78.2 78.2 0 1 0 21.8 100A78.2 78.2 0 1 0 178.2 100Z'
printf '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200"><path fill="#000000" fill-rule="evenodd" d="%s"/></svg>\n' "$MARK" > getclean-light.svg
printf '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200"><path fill="#ffffff" fill-rule="evenodd" d="%s"/></svg>\n' "$MARK" > getclean-dark.svg
TILE=$(mktemp)
printf '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 800"><rect width="800" height="800" fill="#000000"/><path transform="translate(100 100) scale(3)" fill="#ffffff" fill-rule="evenodd" d="%s"/></svg>\n' "$MARK" > "$TILE"
for size in 16 32 48 96; do rsvg-convert --width "$size" --height "$size" --output "tile-$size.png" "$TILE"; done
python3 - <<'PY'
from PIL import Image
# Each picture as 8 bits of grey with no transparency: the square is opaque.
for size in (16, 32, 48, 96):
    Image.open(f"tile-{size}.png").convert("L").save(f"tile-{size}.png", optimize=True)
frames = [Image.open(f"tile-{size}.png").convert("RGBA") for size in (16, 32, 48)]
frames[-1].save("favicon.ico", format="ICO", sizes=[(16, 16), (32, 32), (48, 48)], append_images=frames[:-1])
PY
mv tile-48.png getclean-48.png
mv tile-96.png getclean-96.png
rm -f tile-16.png tile-32.png "$TILE"
