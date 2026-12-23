#!/usr/bin/env bash
# The gate's Radicale round trip (scripts/ci/steps.sh) on this machine's own
# ports, with a PostgreSQL and a Radicale that live only as long as the test.
set -Eeuo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
export CI_RUN_ID="local-$$"
DB_CONTAINER="musubi-task-e2e-db-$$"

cleanup() {
  docker rm --force --volumes "$DB_CONTAINER" "musubi-radicale-$CI_RUN_ID" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker run --rm -d --name "$DB_CONTAINER" \
  -e POSTGRES_USER=musubi \
  -e POSTGRES_PASSWORD=musubi-test \
  -e POSTGRES_DB=musubi_task_e2e \
  -p 127.0.0.1::5432 \
  postgres:17-alpine >/dev/null
scripts/ci.sh step radicale-start

# Over TCP: the server that initialises the database listens on the socket only.
for _ in $(seq 1 30); do
  docker exec "$DB_CONTAINER" pg_isready -h 127.0.0.1 -U musubi -d musubi_task_e2e >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$DB_CONTAINER" pg_isready -h 127.0.0.1 -U musubi -d musubi_task_e2e >/dev/null 2>&1 || {
  echo "PostgreSQL did not become ready." >&2
  exit 1
}
scripts/ci.sh step radicale-healthy

DB_PORT=$(docker port "$DB_CONTAINER" 5432/tcp | awk -F: 'NR == 1 { print $NF }')
DATABASE_URL="postgresql://musubi:musubi-test@127.0.0.1:$DB_PORT/musubi_task_e2e" scripts/ci.sh step radicale-round-trip
