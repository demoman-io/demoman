#!/bin/zsh
# Makes barcode-6s-gop2s.webm and barcode-6s-gop5s.webm: 384x48, 30 fps, 6 s
# (180 frames), VP9. Frame n draws n in 8 vertical bars of 48 px, bar b (left
# to right) white (luma 235) when bit b of n is set, else black (16). The
# keyframe spacing is 60 frames (gop2s) and 150 (gop5s). Run it from anywhere;
# the clips are committed, so rerun only when the design changes.
set -eu
here=${0:A:h}
for g in 60:2s 150:5s; do
  /opt/homebrew/bin/ffmpeg -y -loglevel error -f lavfi \
    -i "color=black:384x48:rate=30,format=gray,geq=lum='16+219*mod(floor(N/pow(2,floor(X/48))),2)'" \
    -t 6 -c:v libvpx-vp9 -g ${g%%:*} -b:v 400k -fflags +bitexact -flags:v +bitexact \
    -map_metadata -1 "$here/barcode-6s-gop${g##*:}.webm"
done
