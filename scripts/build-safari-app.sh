#!/usr/bin/env bash
# Wraps the Safari build of the extension in the macOS app Safari and the App Store require.
# Needs the full Xcode (not only the Command Line Tools).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXTENSION_DIR="$ROOT_DIR/dist/build/safari"
PROJECT_DIR="$ROOT_DIR/safari"
APP_NAME="TexWaller AI Connector"
BUNDLE_ID="${SAFARI_BUNDLE_ID:-com.texwaller.ai-connector}"
# Safari 16.4, the oldest the extension supports, runs on macOS 12 and later.
MIN_MACOS="12.0"

"$ROOT_DIR/scripts/package-release.sh"

# Use Xcode even when xcode-select still points at the Command Line Tools.
if ! xcrun --find safari-web-extension-converter >/dev/null 2>&1 && [ -d /Applications/Xcode.app/Contents/Developer ]; then
  export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi

if ! xcrun --find safari-web-extension-converter >/dev/null 2>&1; then
  echo "safari-web-extension-converter not found: install Xcode and select it with" >&2
  echo "  sudo xcode-select -s /Applications/Xcode.app" >&2
  echo "To try the extension without Xcode, load $EXTENSION_DIR from" >&2
  echo "Safari > Settings > Developer > Add Temporary Extension." >&2
  exit 1
fi

if [ ! -d "$PROJECT_DIR/$APP_NAME" ]; then
  # The project keeps the extension's files inside itself (--copy-resources), so it can
  # be committed and does not depend on dist/.
  xcrun safari-web-extension-converter "$EXTENSION_DIR" \
    --project-location "$PROJECT_DIR" \
    --app-name "$APP_NAME" \
    --bundle-identifier "$BUNDLE_ID" \
    --macos-only \
    --swift \
    --copy-resources \
    --no-open \
    --no-prompt
else
  # Refresh the extension's files in the existing project.
  RESOURCES_DIR="$(find "$PROJECT_DIR/$APP_NAME" -type f -name manifest.json -not -path "*/build/*" -exec dirname {} \; | head -n 1)"
  if [ -z "$RESOURCES_DIR" ]; then
    echo "manifest.json not found in $PROJECT_DIR/$APP_NAME: delete the folder and run this script again." >&2
    exit 1
  fi
  rsync -a --delete "$EXTENSION_DIR/" "$RESOURCES_DIR/"
  echo "Updated $RESOURCES_DIR"
fi

# The converter gives the app an id of its own, a 1.0 version and the newest macOS as the
# minimum: the app id must prefix the extension's, and the rest follows the manifest.
VERSION="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["version"])' "$ROOT_DIR/manifest.safari.json")"
PROJECT_FILE="$(find "$PROJECT_DIR/$APP_NAME/$APP_NAME.xcodeproj" -maxdepth 1 -type f \( -name project.xcproj -o -name project.pbxproj \) | head -n 1)"
sed -i '' -E \
  -e "s/(\"?PRODUCT_BUNDLE_IDENTIFIER\"?( = |: )\"?)[^\";]*TexWaller-AI-Connector(\"?)/\\1$BUNDLE_ID\\3/" \
  -e "s/(\"?MARKETING_VERSION\"?( = |: )\"?)[0-9.]+/\\1$VERSION/" \
  -e "s/(\"?MACOSX_DEPLOYMENT_TARGET\"?( = |: )\"?)[0-9.]+/\\1$MIN_MACOS/" \
  "$PROJECT_FILE"

echo "Xcode project: $PROJECT_DIR/$APP_NAME/$APP_NAME.xcodeproj"
echo "Open it, choose your team under Signing & Capabilities, then Product > Run (or Archive for the App Store)."
