#!/usr/bin/env bash
# pr-access.sh — see and restrict who can open pull requests on an owner's public repos.
#
# NEVER check this file into a target repo. It lives only in this skill.
#
#   list      Every public repo of a user or org, and whether outsiders can open
#             pull requests. Changes nothing.
#   restrict  Set one public repo's pull request policy to "Collaborators only".
#
# This is the permanent repo setting (pull_request_creation_policy), not the
# temporary interaction limits. It does not affect issues or forking.
#
# Requires: gh (https://cli.github.com), authenticated; restrict needs repo admin.

set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: pr-access.sh list <owner>
       pr-access.sh restrict <owner/repo>

  list <owner>            List the public repos of a user or org and whether
                          outsiders can open pull requests. Changes nothing.
  restrict <owner/repo>   Allow only collaborators to open pull requests on this
                          public repo. Requires repo admin. Safe to re-run.

Requires an authenticated gh. Never check this file into a target repo.
USAGE
}

die() { echo "error: $1" >&2; exit 1; }

list_repos() { # $1=owner
  local rows
  # The /users path serves organizations too, and returns public repos only.
  rows=$(gh api --paginate "users/$1/repos?per_page=100" --jq '
    .[] | [
      (if .archived then "no\tarchived"
       elif .has_pull_requests == false then "no\tpull requests off"
       elif .pull_request_creation_policy == "collaborators_only" then "no\tcollaborators only"
       elif .pull_request_creation_policy == "all" then "YES\tanyone"
       else "unknown\tpolicy not returned" end),
      .full_name
    ] | join("\t")') || die "cannot list the public repos of $1 — check the name and your gh auth"

  [[ -n "$rows" ]] || { echo "No public repositories for $1."; return; }

  printf '%-12s %-20s %s\n' "OUTSIDE PRS" "POLICY" "REPOSITORY"
  awk -F '\t' '
    { printf "%-12s %-20s %s\n", $1, $2, $3; count[$1]++ }
    END {
      printf "\n%d public repos: %d allow outside pull requests, %d do not", NR, count["YES"], count["no"]
      if (count["unknown"]) printf ", %d unknown", count["unknown"]
      print ""
    }' <<<"$rows"
}

restrict_repo() { # $1=owner/repo
  local info private archived admin policy
  info=$(gh api "repos/$1" --jq '
    [.private, .archived, (.permissions.admin // false), (.pull_request_creation_policy // "unknown")]
    | join(" ")') || die "cannot read $1 — check the name and your gh auth"
  read -r private archived admin policy <<<"$info"

  [[ "$private" == "false" ]] || die "$1 is not public"
  if [[ "$policy" == "collaborators_only" ]]; then
    echo "$1: already collaborators only"
    return
  fi
  [[ "$archived" == "false" ]] || die "$1 is archived — its settings are read-only"
  [[ "$admin" == "true" ]] || die "you are not an admin of $1"

  policy=$(gh api -X PATCH "repos/$1" -f pull_request_creation_policy=collaborators_only \
    --jq .pull_request_creation_policy) || die "could not update $1"
  [[ "$policy" == "collaborators_only" ]] || die "GitHub did not apply the policy to $1 (have: $policy)"
  echo "$1: now collaborators only"
}

case "${1:-}" in
  -h|--help) usage; exit 0 ;;
esac
[[ $# -eq 2 ]] || { usage >&2; exit 1; }

NAME='[A-Za-z0-9_.-]+'
case "$1" in
  list) [[ "$2" =~ ^$NAME$ ]] || die "list takes a user or org name, got \"$2\"" ;;
  restrict) [[ "$2" =~ ^$NAME/$NAME$ ]] || die "restrict takes owner/repo, got \"$2\"" ;;
  *) usage >&2; exit 1 ;;
esac

command -v gh >/dev/null || die "gh CLI is required (https://cli.github.com)"

case "$1" in
  list) list_repos "$2" ;;
  restrict) restrict_repo "$2" ;;
esac
