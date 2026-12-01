#!/bin/zsh
# Makes barcode-6s-gop2s.webm and barcode-6s-gop5s.webm: 384x48, 30 fps, 6 s
# (180 frames), VP9; and barcode-6s-25fps.webm: the same at 25 fps (150
# frames, a keyframe every 50), a clip whose frames the 30 fps clock splits;
# and barcode-6s-noisy.webm: gop2s with luma noise (+-12) over its bars, about
# 120 KB with its Cues at the front, so it spans several of the 32 KB blocks
# Chrome hands a clip's data over in (a 6 KB clip arrives whole or not at
# all) and its data can run short of where it plays. Frame n draws n in 8 vertical bars of 48 px, bar b (left
# to right) white (luma 235) when bit b of n is set, else black (16). The
# keyframe spacing is 60 frames (gop2s) and 150 (gop5s). The script checks the
# frame count and the keyframe positions after making each clip and fails if
# they are wrong. Set FFMPEG / FFPROBE to override the binaries. The clips are
# committed, so rerun only when the design changes.
set -eu
here=${0:A:h}
ffmpeg=${FFMPEG:-ffmpeg}
ffprobe=${FFPROBE:-ffprobe}
# rate:frames:gop:name:keyframe packets
for g in 30:180:60:gop2s:"1 61 121" 30:180:150:gop5s:"1 151" 25:150:50:25fps:"1 51 101" 30:180:60:noisy:"1 61 121"; do
  rate=${g%%:*}; g=${g#*:}; frames=${g%%:*}; g=${g#*:}
  gop=${g%%:*}; g=${g#*:}; name=${g%%:*}; want=${g#*:}
  out="$here/barcode-6s-$name.webm"
  noise=""; rate_opts=(-b:v 400k)
  [[ $name == noisy ]] && { noise="+24*(random(0)-0.5)"; rate_opts=(-b:v 96k -cues_to_front 1); }
  $ffmpeg -y -loglevel error -f lavfi \
    -i "color=black:384x48:rate=$rate,format=gray,geq=lum='16+219*mod(floor(N/pow(2,floor(X/48))),2)$noise'" \
    -t 6 -c:v libvpx-vp9 -g $gop $rate_opts -fflags +bitexact -flags:v +bitexact \
    -map_metadata -1 "$out"
  flags=$($ffprobe -v error -select_streams v -show_entries packet=flags -of csv=p=0 "$out")
  count=$(print -r -- "$flags" | wc -l | tr -d ' ')
  keys=$(print -r -- "$flags" | grep -n K | cut -d: -f1 | tr '\n' ' ' | sed 's/ $//')
  [[ $count == $frames ]] || { echo "$out: $count frames, want $frames" >&2; exit 1; }
  [[ $keys == $want ]] || { echo "$out: keyframes at packets '$keys', want '$want'" >&2; exit 1; }
done
