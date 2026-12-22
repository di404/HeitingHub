#!/bin/sh
# Builds dist/黑听 Hub.app. "./build.sh install" also copies it to /Applications.
set -eu
cd "$(dirname "$0")"
app="dist/黑听 Hub.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
export MACOSX_DEPLOYMENT_TARGET=26.0
go build -trimpath -ldflags "-s -w" -o "$app/Contents/MacOS/heitinghub" ./cmd/heitinghub
cp macos/Info.plist "$app/Contents/Info.plist"
cp macos/AppIcon.icns "$app/Contents/Resources/AppIcon.icns"
codesign --force --sign - "$app"
echo "$app"
if [ "${1:-}" = install ]; then
  rm -rf "/Applications/黑听 Hub.app"
  ditto "$app" "/Applications/黑听 Hub.app"
  echo "/Applications/黑听 Hub.app"
fi
