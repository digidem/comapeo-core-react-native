#!/usr/bin/env bash
# Runs ./gradlew "$@", retrying only when Gradle fails to download an Android
# SDK component (InstallFailedException, usually a corrupt archive).
set -uo pipefail

log="$(mktemp)"
for attempt in 1 2 3; do
  ./gradlew "$@" 2>&1 | tee "$log"
  status="${PIPESTATUS[0]}"
  if [ "$status" -eq 0 ] || ! grep -q InstallFailedException "$log"; then
    exit "$status"
  fi
  echo "::warning::Gradle SDK component install failed (attempt ${attempt}/3)"
  # Discard the partial download.
  rm -rf "${ANDROID_HOME:-${ANDROID_SDK_ROOT:-/nonexistent}}/.temp"
done
exit "$status"
