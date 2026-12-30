#!/usr/bin/env bash
# Put the public gateway on a server that has Docker. See deploy/README.md.
#
#   SERVER=user@host ./deploy/deploy.sh
#
# Builds the image here, sends it over, saves the database, starts the new version,
# and goes back to the one before it when the new one does not answer.
set -euo pipefail
cd "$(dirname "$0")/.."

: "${SERVER:?Set SERVER, such as SERVER=ubuntu@example.com}"
SSH="ssh ${SSH_OPTIONS:-}"
CONFIG="${CONFIG:-deploy/live.yaml}"
LINK="${LINK:-}" # A container on the server to reach as http://models, if the models are served there.
PORT="${PORT:-8300}"
VERSION="$(date -u +%Y%m%d-%H%M%S)"
IMAGE="ai-failover:$VERSION"

docker build --quiet --platform linux/amd64 --tag "$IMAGE" . >/dev/null
echo "Sending $IMAGE"
docker save "$IMAGE" | gzip | $SSH "$SERVER" 'gunzip | sudo docker load'
$SSH "$SERVER" "sudo mkdir -p /opt/ai-failover && sudo tee '/opt/ai-failover/$VERSION.yaml' >/dev/null" < "$CONFIG"

$SSH "$SERVER" "sudo IMAGE='$IMAGE' VERSION='$VERSION' LINK='$LINK' PORT='$PORT' bash -s" <<'REMOTE'
set -euo pipefail
cd /opt/ai-failover
umask 077
[ -f env ] || { echo "/opt/ai-failover/env is missing. See deploy/README.md."; exit 1; }

# The first time, make the secrets that nobody has to choose.
if [ ! -f db.env ]; then
  password="$(openssl rand -hex 24)"
  printf 'POSTGRES_USER=gateway\nPOSTGRES_DB=gateway\nPOSTGRES_PASSWORD=%s\n' "$password" > db.env
  printf 'DATABASE_URL=postgres://gateway:%s@db:5432/gateway\n' "$password" >> env
fi
grep -q '^ADMIN_KEY=' env || printf 'ADMIN_KEY=%s\n' "$(openssl rand -hex 32)" >> env

# Both containers give way to everything else on the server: little memory, low priority, no privileges.
if ! docker container inspect ai-failover-db >/dev/null 2>&1; then
  docker run --detach --name ai-failover-db --restart unless-stopped \
    --env-file db.env --volume ai-failover-db:/var/lib/postgresql/data \
    --memory 128m --memory-swap 256m --cpu-shares 256 --pids-limit 100 --oom-score-adj 700 --shm-size 32m \
    --security-opt no-new-privileges --log-opt max-size=5m --log-opt max-file=2 \
    postgres:16-alpine -c shared_buffers=16MB -c max_connections=15 -c work_mem=2MB -c maintenance_work_mem=16MB \
    -c max_wal_size=128MB -c min_wal_size=32MB -c jit=off -c max_parallel_workers=0 -c autovacuum_max_workers=1 >/dev/null
fi
docker start ai-failover-db >/dev/null
for _ in $(seq 60); do
  docker exec ai-failover-db pg_isready --quiet --username gateway --host 127.0.0.1 && break
  sleep 1
done

old=""
if docker container inspect ai-failover >/dev/null 2>&1; then
  mkdir -p backups
  docker exec ai-failover-db pg_dump --username gateway --format custom gateway > "backups/$VERSION.dump"
  ls -t backups/*.dump | tail -n +6 | xargs --no-run-if-empty rm --
  old=ai-failover-before
  docker rm --force "$old" >/dev/null 2>&1 || true
  docker stop --time 30 ai-failover >/dev/null
  docker rename ai-failover "$old"
fi

chmod 644 "$VERSION.yaml" # it holds no secrets, and the container is not root
started=yes
docker run --detach --name ai-failover --restart unless-stopped \
  --env-file env --env DATABASE_POOL=6 --env TRUST_PROXY=true --env LOG_REQUESTS=true \
  --env GATEWAY_CONFIG=/app/live.yaml --env NODE_OPTIONS=--max-old-space-size=160 \
  --volume "/opt/ai-failover/$VERSION.yaml:/app/live.yaml:ro" \
  --publish "127.0.0.1:$PORT:3000" --link ai-failover-db:db ${LINK:+--link "$LINK:models"} \
  --memory 288m --memory-swap 576m --cpu-shares 256 --pids-limit 100 --oom-score-adj 800 \
  --read-only --tmpfs /tmp:size=16m --cap-drop ALL --security-opt no-new-privileges \
  --log-opt max-size=5m --log-opt max-file=3 \
  "$IMAGE" >/dev/null || started=no

answers() {
  for _ in $(seq 40); do
    curl --fail --silent --output /dev/null --max-time 3 "http://127.0.0.1:$PORT/health" && return
    sleep 1
  done
  return 1
}

if [ "$started" = yes ] && answers; then
  [ -z "$old" ] || docker rm "$old" >/dev/null
  # Only what belongs to older versions of this app.
  docker images ai-failover --format '{{.Repository}}:{{.Tag}}' | grep -v "^$IMAGE$" |
    xargs --no-run-if-empty docker rmi >/dev/null 2>&1 || true
  find . -maxdepth 1 -name '2*.yaml' ! -name "$VERSION.yaml" -delete
  echo "$IMAGE is running on 127.0.0.1:$PORT"
  exit 0
fi

echo "The new version does not answer. Its last words:"
docker logs --tail 20 ai-failover 2>&1 || true
docker rm --force ai-failover >/dev/null 2>&1 || true
docker rmi "$IMAGE" >/dev/null 2>&1 || true
rm -f "$VERSION.yaml"
if [ -n "$old" ]; then
  docker rename "$old" ai-failover
  docker start ai-failover >/dev/null
  if answers; then echo "The version before it is running again."; else echo "The version before it does not answer either."; fi
fi
exit 1
REMOTE
