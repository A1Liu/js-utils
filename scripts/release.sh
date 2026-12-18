#!/usr/bin/env bash
# Bumps js-utils/package.json and commits "[RELEASE] version X.Y.Z". The publish
# workflow publishes when that commit lands on main.
# Usage: scripts/release.sh [patch|minor|major]
set -euo pipefail

cd "$(dirname "$0")/../js-utils"

if [[ -n "$(git status --porcelain)" ]]; then
  echo "Commit or stash your changes first." >&2
  exit 1
fi

version="$(npm version "${1:-patch}" --no-git-tag-version)"
git add package.json
git commit -m "[RELEASE] version ${version#v}"
