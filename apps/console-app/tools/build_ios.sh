#!/usr/bin/env bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

export IOS_PROJECT_ROOT="${IOS_PROJECT_ROOT:-$PROJECT_ROOT}"
export IOS_BUILD_CONFIG="${IOS_BUILD_CONFIG:-$PROJECT_ROOT/ios/build.env}"

# Under Builda (`ios-build` job, project `yyt-service/apps/console-app`): the
# catalog option names the upload targets (`values.upload_profiles`, the
# console app ships to both stages) and the run id labels the build.
if [[ -n "${BUILDA_EXECUTION_ID:-}" ]]; then
  if [[ -z "${YYT_PROFILES:-}" && -z "${YYT_PROFILE:-}" ]]; then
    export YYT_PROFILES="${BUILDA_PARAM_PROJECT_UPLOAD_PROFILES:-}"
  fi
  export IOS_UPLOAD_BUILD_LABEL="${IOS_UPLOAD_BUILD_LABEL:-builda-ios-$BUILDA_EXECUTION_ID}"
fi

exec "$PROJECT_ROOT/tools/flutter_ios_build.sh" "$@"
