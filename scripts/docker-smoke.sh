#!/usr/bin/env bash
# Optional Docker Compose smoke test for contributors with Docker.
# Not part of `npm test`. Usage: ./scripts/docker-smoke.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if ! command -v docker >/dev/null 2>&1; then
  echo "Skipping Docker smoke test: docker CLI not found."
  exit 0
fi
if ! docker info >/dev/null 2>&1; then
  echo "Skipping Docker smoke test: Docker daemon is not available."
  exit 0
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "Skipping Docker smoke test: docker compose plugin not available."
  exit 0
fi

if docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx 'vibegit'; then
  echo "Error: a container named 'vibegit' already exists (docker-compose.yml sets container_name: vibegit)." >&2
  echo "Stop or remove it before running this smoke test." >&2
  exit 1
fi

pick_port() {
  local p
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    p=$((20000 + RANDOM % 40000))
    if ! (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then
      echo "$p"
      return 0
    fi
  done
  return 1
}

PORT="$(pick_port)" || { echo "Error: could not find a free local port." >&2; exit 1; }
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/vibegit-docker-smoke.XXXXXX")"
PROJECT="vibegit-smoke-$$"
REPO_NAME="smoke-$$"
SMOKE_PASS="vibegit-smoke-admin-pass"
SMOKE_SECRET="vibegit-smoke-internal-secret-0123456789"

export COMPOSE_PROJECT_NAME="$PROJECT"
export VIBEGIT_PORT="$PORT"
export VIBEGIT_BIND_ADDRESS="127.0.0.1"
export VIBEGIT_BASE_URL="http://127.0.0.1:$PORT"
export VIBEGIT_ADMIN_PASSWORD="$SMOKE_PASS"
export VIBEGIT_SECRET="$SMOKE_SECRET"

compose() { docker compose -p "$PROJECT" -f "$ROOT/docker-compose.yml" "$@"; }

cleanup() {
  local code=$?
  trap - EXIT INT TERM
  compose down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$TMP_DIR"
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

health_ok() {
  local line
  exec 3<>"/dev/tcp/127.0.0.1/$PORT" 2>/dev/null || return 1
  printf 'GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n' >&3
  IFS= read -r -t 2 line <&3 || { exec 3>&-; return 1; }
  exec 3>&- 2>/dev/null || true
  case "$line" in
    'HTTP/1.1 200'*|'HTTP/1.0 200'*) return 0 ;;
    *) return 1 ;;
  esac
}

echo "==> Building Dockerfile and starting docker-compose.yml on 127.0.0.1:$PORT"
compose up -d --build

echo "==> Polling /healthz"
healthy=0
for _ in $(seq 1 90); do
  if health_ok; then healthy=1; break; fi
  sleep 1
done
if [ "$healthy" -ne 1 ]; then
  echo "Error: /healthz did not become healthy in time." >&2
  compose logs --no-color --tail=50 >&2 || true
  exit 1
fi
echo "    /healthz is healthy"

echo "==> Checking container runs as non-root"
CONTAINER_UID="$(compose exec -T vibegit node -p 'process.getuid()' | tr -d '\r\n')"
if [ -z "$CONTAINER_UID" ] || [ "$CONTAINER_UID" = "0" ]; then
  echo "Error: container process runs as root (uid=${CONTAINER_UID:-unknown})." >&2
  exit 1
fi
echo "    container uid=$CONTAINER_UID"

echo "==> Creating a public test repository via the API"
REPO_FULL="$(compose exec -T -e SMOKE_PASS="$SMOKE_PASS" -e SMOKE_REPO="$REPO_NAME" vibegit node - <<'NODE'
const base = 'http://127.0.0.1:3000';
async function call(path, opts) {
  const res = await fetch(base + path, opts);
  const text = await res.text();
  if (!res.ok) throw new Error(`${(opts && opts.method) || 'GET'} ${path} -> ${res.status}: ${text}`);
  return JSON.parse(text);
}
(async () => {
  const login = await call('/api/v1/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: process.env.SMOKE_PASS }),
  });
  const repo = await call('/api/v1/user/repos', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${login.token}` },
    body: JSON.stringify({ name: process.env.SMOKE_REPO, private: false, auto_init: true }),
  });
  process.stdout.write(repo.full_name);
})().catch((e) => { console.error(e.message); process.exit(1); });
NODE
)"
echo "    created $REPO_FULL"

echo "==> Anonymous git clone from host"
mkdir -p "$TMP_DIR/home"
printf '' > "$TMP_DIR/empty-gitconfig"
printf '#!/bin/sh\nexit 1\n' > "$TMP_DIR/deny-askpass.sh"
chmod 700 "$TMP_DIR/deny-askpass.sh"
env HOME="$TMP_DIR/home" XDG_CONFIG_HOME="$TMP_DIR/home/.config" \
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$TMP_DIR/empty-gitconfig" \
  GIT_TERMINAL_PROMPT=0 GIT_ASKPASS="$TMP_DIR/deny-askpass.sh" SSH_ASKPASS="$TMP_DIR/deny-askpass.sh" \
  git clone --quiet "http://127.0.0.1:$PORT/$REPO_FULL.git" "$TMP_DIR/clone"
if [ ! -f "$TMP_DIR/clone/README.md" ]; then
  echo "Error: anonymous clone did not contain README.md." >&2
  exit 1
fi
echo "    cloned $(git -C "$TMP_DIR/clone" rev-parse --short HEAD)"
echo "==> Docker smoke test passed"
