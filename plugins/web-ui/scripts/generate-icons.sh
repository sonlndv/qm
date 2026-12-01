#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../public"

for size in 180 192 512; do
  rsvg-convert -w "$size" -h "$size" -o "icon-$size.png" brand-mark.svg
done

rsvg-convert -w 448 -h 448 --page-width 512 --page-height 512 --left 32 --top 32 \
  --background-color '#4f46e5' -o icon-maskable-512.png brand-mark.svg
