#!/usr/bin/env bash
# Transcode a VHS session.gif into a web-ready autoplay MP4 + matching poster.
#
# Usage:
#   clip.sh <session.gif> <out-name> <ss> <dur> <speed> [crop_top=0] [crop_bottom=20] [scale_w=1600]
#
# Env:
#   CLIP_OUT   output dir (default: clips, i.e. site/clips when run from site/)
#
# Produces:  $CLIP_OUT/<out-name>.mp4  and  $CLIP_OUT/<out-name>-poster.webp
# Poster is the TRIMMED MP4's final frame — guaranteed identical to the clip's
# last frame, so it never reintroduces content you cut out of the video (e.g. a
# trailing secret) and never shifts layout. To choose a different poster frame,
# end the clip there (shorten <dur>) or pass your own webp.
set -euo pipefail

GIF="$1"; NAME="$2"; SS="$3"; DUR="$4"; SPEED="$5"
CT="${6:-0}"; CB="${7:-20}"; SW="${8:-1600}"
OUT_DIR="${CLIP_OUT:-clips}"
mkdir -p "$OUT_DIR"

ffmpeg -hide_banner -y -ss "$SS" -i "$GIF" -t "$DUR" \
  -vf "crop=in_w:in_h-${CT}-${CB}:0:${CT},setpts=PTS/${SPEED},fps=24,scale=${SW}:-2" \
  -c:v libx264 -preset slow -crf 26 -pix_fmt yuv420p -movflags +faststart \
  "$OUT_DIR/$NAME.mp4"

# Final-frame poster from the TRIMMED MP4 (not the source GIF): guarantees the
# poster matches the clip's last frame and can't leak trimmed-out content. The
# MP4 is already cropped+scaled, so no re-crop here. Brew ffmpeg often lacks the
# webp encoder, so PNG -> PIL.
ffmpeg -hide_banner -y -sseof -0.5 -i "$OUT_DIR/$NAME.mp4" -frames:v 1 -update 1 "/tmp/_poster_$NAME.png"
python3 - "$NAME" "$OUT_DIR" <<'PY'
import sys
from PIL import Image
name, out = sys.argv[1], sys.argv[2]
img = Image.open(f"/tmp/_poster_{name}.png").convert("RGB")
img.save(f"{out}/{name}-poster.webp", "WEBP", quality=84, method=6)
print(f"wrote {out}/{name}.mp4 + {out}/{name}-poster.webp  ({img.size})")
PY
