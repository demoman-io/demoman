#!/bin/zsh
# Makes barcode-6s-gop2s.webm and barcode-6s-gop5s.webm: 384x48, 30 fps, 6 s
# (180 frames), VP9. Frame n draws n in 8 vertical bars of 48 px, bar b (left
# to right) white (luma 235) when bit b of n is set, else black (16). The
# keyframe spacing is 60 frames (gop2s) and 150 (gop5s). The script checks the
# frame count and the keyframe positions after making each clip and fails if
# they are wrong. Set FFMPEG / FFPROBE to override the binaries. The clips are
# committed, so rerun only when the design changes.
set -eu
here=${0:A:h}
ffmpeg=${FFMPEG:-ffmpeg}
ffprobe=${FFPROBE:-ffprobe}
for g in 60:2s:"1 61 121" 150:5s:"1 151"; do
  gop=${g%%:*}; rest=${g#*:}; name=${rest%%:*}; want=${rest#*:}
  out="$here/barcode-6s-gop$name.webm"
  $ffmpeg -y -loglevel error -f lavfi \
    -i "color=black:384x48:rate=30,format=gray,geq=lum='16+219*mod(floor(N/pow(2,floor(X/48))),2)'" \
    -t 6 -c:v libvpx-vp9 -g $gop -b:v 400k -fflags +bitexact -flags:v +bitexact \
    -map_metadata -1 "$out"
  flags=$($ffprobe -v error -select_streams v -show_entries packet=flags -of csv=p=0 "$out")
  count=$(print -r -- "$flags" | wc -l | tr -d ' ')
  keys=$(print -r -- "$flags" | grep -n K | cut -d: -f1 | tr '\n' ' ' | sed 's/ $//')
  [[ $count == 180 ]] || { echo "$out: $count frames, want 180" >&2; exit 1; }
  [[ $keys == $want ]] || { echo "$out: keyframes at packets '$keys', want '$want'" >&2; exit 1; }
done
