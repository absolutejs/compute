#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
if ! awk '/^MemAvailable:/ {ok=($2 >= 3145728)} END {exit !ok}' /proc/meminfo; then
  echo 'Need 3 GiB available before starting' >&2
  exit 1
fi
# Never accept an application database URL. The only server used here
# belongs to this invocation and publishes a random loopback port.
dir=$(mktemp -d /tmp/compute-deployment-XXXXXX)
pg=
cleanup() {
  if [[ -n "$pg" ]]; then docker rm -f -v "$pg" >/dev/null || true; fi
  rm -rf -- "$dir"
}
trap cleanup EXIT
POSTGRES_PASSWORD=$(openssl rand -hex 24)
export POSTGRES_PASSWORD
mkdir "$dir/control"
pg=$(docker run -d --memory=256m --memory-swap=256m --cpus=1 --pids-limit=64 \
  --tmpfs /var/lib/postgresql/data:rw,size=128m --publish 127.0.0.1::5432 \
  -e POSTGRES_PASSWORD -e POSTGRES_DB=compute_test --entrypoint sh \
  --mount "type=bind,src=$dir/control,dst=/control,readonly" postgres:16-alpine -ec '
    # Keep the same tmpfs and port across a fast PostgreSQL restart.
    set -- postgres -c shared_buffers=16MB -c max_connections=15
    docker-entrypoint.sh "$@" &
    server=$!
    while [ ! -f /control/stop ]; do sleep 0.05; done
    kill -INT "$server"
    wait "$server"
    while [ ! -f /control/start ]; do sleep 0.05; done
    exec docker-entrypoint.sh "$@"
  ')
for i in {1..40}; do
  if docker exec "$pg" pg_isready -h 127.0.0.1 -U postgres -d compute_test >/dev/null; then break; fi
  sleep 0.5
done
docker exec "$pg" pg_isready -h 127.0.0.1 -U postgres -d compute_test >/dev/null
port=$(docker port "$pg" 5432/tcp)
[[ $port =~ ^127\.0\.0\.1:[0-9]+$ ]]
printf '%s' "postgresql://postgres:$POSTGRES_PASSWORD@$port/compute_test" > "$dir/db"
unset POSTGRES_PASSWORD
case ${1:-} in ""|--smoke|--load) ;; *) exit 2 ;; esac
quota=200%
if [[ ${1:-} == --load && ${GITHUB_ACTIONS:-} == true ]]; then quota=300%; fi
scope=(systemd-run --user --scope)
if [[ ${GITHUB_ACTIONS:-} == true ]]; then
  scope=(sudo systemd-run --quiet --pipe --wait --collect --working-directory="$PWD"
    --uid="$(id -u)" --gid="$(id -g)" --setenv="PATH=$PATH" --setenv="HOME=$HOME")
fi
"${scope[@]}" -p MemoryMax=896M -p MemorySwapMax=0 -p CPUQuota="$quota" -p TasksMax=96 \
  nice -n 15 timeout -k 5 170 bun --no-env-file tests/deployment/verify.ts "$dir" "${1:-}"
