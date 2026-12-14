#!/usr/bin/env bash
# add-label.sh — ADD triage labels to an ework mirror issue through the Gitea
# shim, for the "label on pickup" hard rule.
#
# Usage:
#   add-label.sh <owner> <repo> <issue-number> <label> [label ...]
#
# ADD-ONLY by design (owner policy 2026-11-17): it attaches the given labels
# and never removes existing ones nor reorders. Labels that do not exist yet
# are auto-created by the endpoint with a default color. This is a thin client
# over PUT /api/v1/repos/:owner/:repo/issues/:n/labels implemented in this
# repo's packages/web/src/giteaApi.ts — there is deliberately no detach path.
#
# Endpoint / auth resolution, in order:
#   1. $GITEA_URL / $GITEA_TOKEN from the environment.
#   2. $DAEMON_ENV_FILE if it points at a readable .env.
#   3. A scan of the known ework-daemon .env locations (documented sandbox-VM
#      path, the daemon-host share dir, and a bounded find fallback).
#
# Exit status: 0 on success, 1 on request/resolution failure, 2 on bad usage.
set -uo pipefail

prog="$(basename "$0")"

if [ "$#" -lt 4 ]; then
  echo "usage: $prog <owner> <repo> <issue-number> <label> [label ...]" >&2
  exit 2
fi

owner="$1"; repo="$2"; num="$3"; shift 3
labels=("$@")

if ! [[ "$num" =~ ^[0-9]+$ ]]; then
  echo "$prog: issue-number must be an integer, got '$num'" >&2
  exit 2
fi

gitea_url="${GITEA_URL:-}"
gitea_token="${GITEA_TOKEN:-}"

# --- locate the daemon .env when the vars are not already in the env -------
find_daemon_env() {
  local f
  if [ -n "${DAEMON_ENV_FILE:-}" ] && [ -f "${DAEMON_ENV_FILE}" ]; then
    printf '%s' "${DAEMON_ENV_FILE}"; return 0
  fi
  for f in \
    "/var/lib/ework-daemon/share/ework-daemon/.env" \
    "/var/lib/ework-daemon/share/opencode-workdir/.env" \
    "${HOME:-/home/dog}/.local/share/ework-daemon-host/share/ework-daemon/.env" \
    "${HOME:-/home/dog}/.local/share/ework-daemon/share/ework-daemon/.env"
  do
    if [ -f "$f" ]; then printf '%s' "$f"; return 0; fi
  done
  # Bounded fallback: first real .env (never a .env.bak-*) under the usual
  # daemon share roots. Exact-name match keeps backups out.
  f="$(find "${HOME:-/home/dog}/.local/share" /var/lib \
        -maxdepth 6 -type f -name '.env' \
        -path '*ework-daemon*/.env' 2>/dev/null | head -1)"
  if [ -n "$f" ]; then printf '%s' "$f"; return 0; fi
  return 1
}

if [ -z "$gitea_url" ] || [ -z "$gitea_token" ]; then
  if env_file="$(find_daemon_env)"; then
    [ -n "$gitea_url" ]   || gitea_url="$(grep -E '^GITEA_URL='   "$env_file" | head -1 | cut -d= -f2- | tr -d '"\r')"
    [ -n "$gitea_token" ] || gitea_token="$(grep -E '^GITEA_TOKEN=' "$env_file" | head -1 | cut -d= -f2- | tr -d '"\r')"
  fi
fi

if [ -z "$gitea_url" ] || [ -z "$gitea_token" ]; then
  echo "$prog: could not resolve GITEA_URL / GITEA_TOKEN." >&2
  echo "  export GITEA_URL + GITEA_TOKEN, or set DAEMON_ENV_FILE to the daemon .env." >&2
  exit 1
fi

# --- build the JSON body: a bare array (Gitea-native shape) ----------------
if command -v jq >/dev/null 2>&1; then
  payload="$(jq -cn --args '$ARGS.positional' -- "${labels[@]}")"
else
  payload="["; first=1
  for l in "${labels[@]}"; do
    esc="${l//\\/\\\\}"; esc="${esc//\"/\\\"}"; esc="${esc//$'\t'/\\t}"
    [ "$first" -eq 1 ] || payload+=","
    payload+="\"${esc}\""; first=0
  done
  payload+="]"
fi

url="${gitea_url%/}/api/v1/repos/${owner}/${repo}/issues/${num}/labels"

# Capture body + status separately so a multi-line body cannot confuse parsing.
hdr="$(mktemp "${TMPDIR:-/tmp}/add-label.XXXXXX")"
trap 'rm -f "$hdr"' EXIT
code="$(curl -s -o "$hdr" -w '%{http_code}' -X PUT \
  -H "Authorization: token ${gitea_token}" \
  -H 'Content-Type: application/json' \
  --data-binary "$payload" "$url")"
body="$(cat "$hdr")"

case "$code" in
  200|201)
    echo "$prog: added [${labels[*]}] to ${owner}/${repo}#${num}"
    if command -v jq >/dev/null 2>&1; then
      echo "$body" | jq -r '.[]?.name // empty' 2>/dev/null | sed 's/^/  now has: /'
    fi
    exit 0
    ;;
  *)
    echo "$prog: failed (HTTP ${code}) on ${owner}/${repo}#${num}: ${body}" >&2
    exit 1
    ;;
esac