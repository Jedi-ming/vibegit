#!/usr/bin/env bash
set -euo pipefail

if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
  echo "Docker CLI or daemon is unavailable; skipping optional Docker smoke test."
  exit 0
fi

SUFFIX="$$"
CONTAINER="vibegit-smoke-${SUFFIX}"
VOLUME="vibegit-smoke-data-${SUFFIX}"
IMAGE="vibegit:smoke-${SUFFIX}"
WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/vibegit-docker-smoke.XXXXXX")"

cleanup() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
  docker image rm "$IMAGE" >/dev/null 2>&1 || true
  rm -rf "$WORKDIR"
}
trap cleanup EXIT

PORT="$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});')"
BASE="http://127.0.0.1:${PORT}"
ADMIN_PASS="DockerSmokePass#$(date +%s)"
SECRET="docker-smoke-secret-$(date +%s)-abcdef1234567890"

echo "==> Building Docker image ($IMAGE)"
docker build -t "$IMAGE" .

echo "==> Starting non-root container on $BASE"
docker run -d --name "$CONTAINER" -p "127.0.0.1:${PORT}:3000" \
  -e VIBEGIT_ADMIN_PASSWORD="$ADMIN_PASS" \
  -e VIBEGIT_SECRET="$SECRET" \
  -e VIBEGIT_BASE_URL="$BASE" \
  -v "${VOLUME}:/data" \
  "$IMAGE" >/dev/null

for i in $(seq 1 60); do
  if curl -fsS --max-time 3 "$BASE/healthz" >/dev/null 2>&1; then break; fi
  if [ "$i" -eq 60 ]; then echo "Container health timeout"; docker logs "$CONTAINER" || true; exit 1; fi
  sleep 1
done

UID_IN_CONTAINER="$(docker exec "$CONTAINER" id -u | tr -d '[:space:]')"
if [ "$UID_IN_CONTAINER" != "10001" ]; then
  echo "Expected non-root uid 10001, got $UID_IN_CONTAINER" >&2
  exit 1
fi

LOGIN_JSON="$(curl -fsS -H 'Content-Type: application/json' -d "{\"username\":\"admin\",\"password\":\"$ADMIN_PASS\"}" "$BASE/api/v1/auth/login")"
TOKEN="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).token)' "$LOGIN_JSON")"
curl -fsS -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"container-smoke","description":"Docker smoke repo","auto_init":true}' \
  "$BASE/api/v1/user/repos" >/dev/null

echo "==> Anonymous git clone from container-backed server"
mkdir -p "$WORKDIR/home"
: > "$WORKDIR/empty-gitconfig"
GIT_SAFE=(env HOME="$WORKDIR/home" XDG_CONFIG_HOME="$WORKDIR/home/.config" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$WORKDIR/empty-gitconfig" GIT_CONFIG_SYSTEM=/dev/null GIT_TERMINAL_PROMPT=0)
"${GIT_SAFE[@]}" git -c credential.helper= clone "$BASE/admin/container-smoke.git" "$WORKDIR/clone" >/dev/null 2>&1
echo "container smoke push" > "$WORKDIR/clone/smoke.txt"
"${GIT_SAFE[@]}" git -C "$WORKDIR/clone" -c credential.helper= add smoke.txt
"${GIT_SAFE[@]}" git -C "$WORKDIR/clone" -c credential.helper= -c user.name=Smoke -c user.email=smoke@test commit -m 'docker smoke push' >/dev/null
BASIC="$(printf 'admin:%s' "$TOKEN" | base64 | tr -d '\n')"
"${GIT_SAFE[@]}" git -C "$WORKDIR/clone" -c credential.helper= -c "http.extraHeader=Authorization: Basic $BASIC" push origin main >/dev/null

echo "==> Restarting container to verify /data volume persistence"
docker restart "$CONTAINER" >/dev/null
for i in $(seq 1 45); do
  if curl -fsS --max-time 3 "$BASE/healthz" >/dev/null 2>&1; then break; fi
  if [ "$i" -eq 45 ]; then echo "Container failed to recover after restart"; docker logs "$CONTAINER" || true; exit 1; fi
  sleep 1
done

COMMITS="$(curl -fsS "$BASE/api/v1/repos/admin/container-smoke/commits?ref=main")"
node -e 'const d=JSON.parse(process.argv[1]); if(!d.commits.some(c=>c.message==="docker smoke push")) process.exit(1);' "$COMMITS"

echo "DOCKER_SMOKE_OK: non-root uid=10001, anonymous clone, authenticated push and volume persistence after restart verified"
