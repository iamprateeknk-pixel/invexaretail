#!/usr/bin/env bash
set -euo pipefail

log=$(mktemp)
trap 'rm -f -- "$log"' EXIT
flutter_command=flutter
if [[ "${OS:-}" == Windows_NT ]]; then
  flutter_command=flutter.bat
fi

for attempt in 1 2 3; do
  if "$flutter_command" "$@" 2>&1 | tee "$log"; then
    exit 0
  else
    statuses=("${PIPESTATUS[@]}")
  fi
  if (( statuses[1] != 0 )); then exit "${statuses[1]}"; fi
  if (( attempt == 3 )) ||
    ! grep -Eq 'Hash of downloaded file (lib)?sqlite3mc\.[^ ]+ is [0-9a-f]{64}, expected [0-9a-f]{64}\.|Received status code 429 from server|Build step for pdfium failed: [0-9]+' "$log"; then
    exit "${statuses[0]}"
  fi
  # The SQLite hook verifies each download before promoting its temporary file.
  echo "Native dependency setup failed. Retrying ($attempt of 2)." >&2
  sleep "$((attempt * 30))"
done
