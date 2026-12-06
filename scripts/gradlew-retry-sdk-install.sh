#!/usr/bin/env bash
set -uo pipefail

# Runs ./gradlew from the current directory, retrying only when the Android
# Gradle Plugin fails to auto-install an SDK component mid-build.
#
# AGP downloads whatever the build needs and is missing (NDKs, CMake, SDK
# platforms) during configuration/build, with no retry of its own. A corrupt
# download ("Error on ZipFile unknown archive") fails the build with
# `com.android.builder.sdk.InstallFailedException`. Rather than pre-installing
# a hard-coded list of components in CI — which silently drifts from what the
# build actually resolves on every Expo/React Native/module bump — we let
# Gradle stay the single source of truth and retry the whole invocation when,
# and only when, that exception appears. Any other failure exits immediately
# with Gradle's status, so real build/test failures are never retried.
#
# Before each retry, the components named in the failure are purged so a
# partial install isn't mistaken for a complete one.
#
# Under GitHub Actions, the components Gradle downloaded are reported as a
# `::notice::`, so what each build downloads stays visible in the run summary.
#
# Usage (from a Gradle project dir, e.g. apps/integration/android):
#   ../../../scripts/gradlew-retry-sdk-install.sh <gradle args...>
#
# Env:
#   GRADLE_SDK_INSTALL_ATTEMPTS  total attempts (default 3)
#   ANDROID_HOME / ANDROID_SDK_ROOT  SDK location used for purging

max_attempts="${GRADLE_SDK_INSTALL_ATTEMPTS:-3}"
sdk_root="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
log="$(mktemp)"
installed="$(mktemp)"
trap 'rm -f "$log" "$installed"' EXIT

report_installs() {
  [ -n "${GITHUB_ACTIONS:-}" ] || return 0
  [ -s "$installed" ] || return 0
  local list
  list="$(sort -u "$installed" | paste -sd ',' - | sed 's/,/, /g')"
  echo "::notice title=SDK components downloaded by Gradle::${list}"
}

# Purges each component listed under AGP's "Failed to install the following
# SDK components:" header, e.g. `ndk;27.0.12077973` → $SDK/ndk/27.0.12077973.
purge_failed_components() {
  if [ -z "$sdk_root" ]; then
    echo "gradlew-retry: ANDROID_HOME not set; cannot purge partial installs" >&2
    return 0
  fi
  local pkg dir
  awk '/Failed to install the following SDK components:/ {grab=1; next}
       grab && $1 ~ /;/ {print $1; next}
       grab {grab=0}' "$log" | sort -u | while read -r pkg; do
    # Only accept plain sdkmanager package paths (no slashes, dots-only, etc.).
    if [[ ! "$pkg" =~ ^[A-Za-z0-9._-]+(\;[A-Za-z0-9._-]+)+$ ]]; then
      echo "gradlew-retry: skipping unexpected package name '$pkg'" >&2
      continue
    fi
    dir="$sdk_root/${pkg//;//}"
    echo "gradlew-retry: purging $dir"
    rm -rf "$dir"
  done
  # sdkmanager's scratch space for in-flight downloads/unzips.
  rm -rf "$sdk_root/.temp"
}

for attempt in $(seq 1 "$max_attempts"); do
  ./gradlew "$@" 2>&1 | tee "$log"
  status="${PIPESTATUS[0]}"

  sed -n 's/.*Preparing "Install \(.*\)"\.$/\1/p' "$log" >> "$installed"

  if [ "$status" -eq 0 ]; then
    report_installs
    exit 0
  fi

  if ! grep -q 'InstallFailedException' "$log"; then
    report_installs
    exit "$status"
  fi

  if [ "$attempt" -lt "$max_attempts" ]; then
    echo "::warning::Gradle SDK component install failed (attempt ${attempt}/${max_attempts}); purging and retrying"
    purge_failed_components
    sleep 10
  fi
done

echo "::error::Gradle SDK component install failed after ${max_attempts} attempts"
report_installs
exit "$status"
