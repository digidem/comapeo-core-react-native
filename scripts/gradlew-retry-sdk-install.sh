#!/usr/bin/env bash
# Runs ./gradlew with the given arguments, retrying only when the Android
# Gradle Plugin fails to download an SDK component mid-build (a corrupt zip
# surfaces as InstallFailedException; AGP has no retry of its own). Any other
# failure exits straight away with Gradle's status.
set -uo pipefail

log="$(mktemp)"
for attempt in 1 2 3; do
  ./gradlew "$@" 2>&1 | tee "$log"
  status="${PIPESTATUS[0]}"
  if [ "$status" -eq 0 ] || ! grep -q InstallFailedException "$log"; then
    exit "$status"
  fi
  echo "::warning::Gradle SDK component install failed (attempt ${attempt}/3)"
  # Drop the half-downloaded archive so the next attempt starts clean.
  rm -rf "${ANDROID_HOME:-${ANDROID_SDK_ROOT:-/nonexistent}}/.temp"
done
exit "$status"
