#!/usr/bin/env bash
set -euo pipefail

latest_tag() {
  git tag --sort=-v:refname --merged origin/main |
    awk '/^v[0-9]+\.[0-9]+\.[0-9]+$/ && !found { print; found=1 }'
}

tag=$(latest_tag)
if [[ -z "$tag" ]]; then
  echo "No stable release tag on origin/main." >&2
  exit 1
fi

if [[ "$(gh api "repos/${GH_REPO}/releases/latest" --jq .tag_name 2>/dev/null)" == "$tag" ]]; then
  echo "$tag is already the latest published release."
  exit 0
fi

for ((attempt=1; attempt<=40; attempt++)); do
  if health=$(curl -fsS --max-time 5 https://kipclip.com/api/health) &&
    jq -e --arg tag "$tag" '.ok == true and .version == $tag' <<<"$health" >/dev/null; then
    break
  fi
  if ((attempt == 40)); then
    echo "Production did not report $tag healthy. Check the rollout or release pin, then rerun this workflow." >&2
    exit 1
  fi
  sleep 10
done

# A newer tag may have landed while this run was waiting for production.
git fetch --tags origin main
if [[ "$(latest_tag)" != "$tag" ]]; then
  echo "$tag was superseded. The next run will publish the newer tag when healthy."
  exit 0
fi
curl -fsS --max-time 5 https://kipclip.com/api/health |
  jq -e --arg tag "$tag" '.ok == true and .version == $tag' >/dev/null

if release=$(gh release view "$tag" --json isDraft,isPrerelease); then
  if ! jq -e '.isDraft == false and .isPrerelease == false' <<<"$release" >/dev/null; then
    echo "$tag has a draft or prerelease on GitHub. Review it before publishing." >&2
    exit 1
  fi
  gh release edit "$tag" --latest
else
  notes=$(mktemp)
  trap 'rm -f "$notes"' EXIT
  git show "$tag:CHANGELOG.md" | python3 -c '
import re
import sys

changelog = sys.stdin.read()
version = re.escape(sys.argv[1].removeprefix("v"))
section = re.search(rf"^## \[{version}\][^\n]*\n(.*?)(?=^## |\Z)", changelog, re.M | re.S)
if not section or not section[1].strip():
    sys.exit(f"Missing changelog notes for {sys.argv[1]}")
body = section[1].strip()
refs = re.findall(r"^\[([^\]]+)\]: (.*)$", changelog, re.M)
print(body)
for label, url in refs:
    if f"][{label}]" in body:
        print(f"\n[{label}]: {url}")
' "$tag" > "$notes"
  gh release create "$tag" --verify-tag --latest --title "$tag" --notes-file "$notes"
fi

[[ "$(gh api "repos/${GH_REPO}/releases/latest" --jq .tag_name)" == "$tag" ]]
