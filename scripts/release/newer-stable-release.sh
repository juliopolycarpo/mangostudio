#!/usr/bin/env bash
# Guard for the names that mean "the current stable version": GitHub's Latest
# marker, npm's `latest`, the floating GHCR tags, the Homebrew formula and the
# Scoop manifest.
# Re-running a failed job of an old release must not move them back.
# Source this file, then call
#   newer="$(newer_stable_release <version>)"
#
# Prints the tag of the newest published stable release when it is newer than
# <version>, and nothing otherwise, with a notice on stderr so that it does not
# mix with the result. Asks GitHub at the moment it is called: a re-run of
# failed jobs reuses the outputs of the jobs that passed, so an answer computed
# in an earlier job would be as old as the first run.
#
# Failure propagation is explicit (`|| return`), as in publish-release.sh.

# shellcheck source=retry.sh
source "$(dirname "${BASH_SOURCE[0]}")/retry.sh"

newer_stable_release() {
  local version="$1" tags newest
  if ! tags="$(retry_command 3 30 gh release list --exclude-drafts --exclude-pre-releases --limit 1000 --json tagName --jq '.[].tagName')"; then
    echo "Failed to list the stable releases to compare ${version} with" >&2
    return 1
  fi

  # The protocol releases (protocol-v*) share the repository and are left out.
  newest="$(
    {
      printf '%s\n' "$version"
      printf '%s\n' "$tags" | sed -n -E 's/^v([0-9]+\.[0-9]+\.[0-9]+)$/\1/p'
    } | sort -t . -k 1,1n -k 2,2n -k 3,3n | tail -n 1
  )" || return
  [ "$newest" != "$version" ] || return 0

  echo "::notice::v${newest} is a newer stable release than v${version}; the current-version names of this channel stay where they are" >&2
  printf 'v%s\n' "$newest"
}
