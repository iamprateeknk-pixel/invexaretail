#!/usr/bin/env bash
set -euo pipefail

mode=$1
shift
if [[ $# -ne 1 || ! -f "$1" ]]; then
  echo 'Expected one exported iOS IPA.' >&2
  exit 1
fi
expanded=$(mktemp -d "${RUNNER_TEMP:?A temporary runner directory is required}/invexa-ipa-verify.XXXXXX")
ditto -x -k "$1" "$expanded"
app=("$expanded"/Payload/*.app)
test "${#app[@]}" -eq 1
test -x "${app[0]}/Runner"
plutil -convert json -o - "${app[0]}/Info.plist" | node mobile/scripts/ios-bundle.mjs

if [[ "$mode" == release ]]; then
  codesign --verify --deep --strict "${app[0]}"
  signature=$(codesign -dvv "${app[0]}" 2>&1)
  grep -Fxq "TeamIdentifier=${IOS_TEAM_ID:?The release signing team is required}" <<< "$signature"
fi
