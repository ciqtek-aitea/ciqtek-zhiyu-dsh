#!/bin/sh
# Renders the app icon into ios/ and android/ (run from mobile/).
set -e
cd "$(dirname "$0")/../.."
r() { rsvg-convert -w "$2" -h "$2" "assets/icon/$1" -o "$3"; }
ios=ios/Runner/Assets.xcassets/AppIcon.appiconset
for f in "$ios"/Icon-App-*.png; do
  n=$(basename "$f" .png | sed -E 's/Icon-App-//')
  size=${n%@*}; pt=${size%x*}; scale=${n#*@}; scale=${scale%x}
  px=$(python3 -c "print(round(float('$pt')*$scale))")
  r app.svg "$px" "$f"
done
# iOS rejects an icon with an alpha channel.
for f in "$ios"/Icon-App-*.png; do magick "$f" -background '#8b6cff' -alpha remove -alpha off "$f"; done
res=android/app/src/main/res
for d in mdpi:1 hdpi:1.5 xhdpi:2 xxhdpi:3 xxxhdpi:4; do
  name=${d%:*}; k=${d#*:}
  legacy=$(python3 -c "print(round(48*$k))")
  layer=$(python3 -c "print(round(108*$k))")
  mkdir -p "$res/mipmap-$name"
  rsvg-convert -w "$legacy" -h "$legacy" ../icon.svg -o "$res/mipmap-$name/ic_launcher.png"
  r foreground.svg "$layer" "$res/mipmap-$name/ic_launcher_foreground.png"
  r background.svg "$layer" "$res/mipmap-$name/ic_launcher_background.png"
  r monochrome.svg "$layer" "$res/mipmap-$name/ic_launcher_monochrome.png"
done
# The status bar icon of notifications: white, 24dp.
for d in mdpi:1 hdpi:1.5 xhdpi:2 xxhdpi:3 xxxhdpi:4; do
  name=${d%:*}; k=${d#*:}
  mkdir -p "$res/drawable-$name"
  r notify.svg "$(python3 -c "print(round(24*$k))")" "$res/drawable-$name/ic_stat_notify.png"
done
mkdir -p "$res/mipmap-anydpi-v26"
cat > "$res/mipmap-anydpi-v26/ic_launcher.xml" <<'XML'
<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@mipmap/ic_launcher_background" />
    <foreground android:drawable="@mipmap/ic_launcher_foreground" />
    <monochrome android:drawable="@mipmap/ic_launcher_monochrome" />
</adaptive-icon>
XML
echo "icons written"
