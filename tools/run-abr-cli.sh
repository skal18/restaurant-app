#!/usr/bin/env bash
set -euo pipefail
umask 077

# This script uses throwaway runner containers only. No host database or published port.
work=$1
pref=$2
[[ $pref =~ ^(0[1-9]|[1-3][0-9]|4[0-7])$ ]]
version=3.0.52
commit=8215e09e805713f97f65604a8acd9e6dbf5d0bf5
project="abr-dry-run-$(basename "$work" | tr '[:upper:]' '[:lower:]')"
mkdir -p "$work/downloads" "$work/cache"
cleanup() {
  docker rm -fv "$project-db" >/dev/null 2>&1 || true
  docker network rm "$project" >/dev/null 2>&1 || true
}
trap cleanup EXIT

printf 'source\n' > "$work/cli-stage.txt"
git clone --quiet --depth 1 --branch "$version" https://github.com/digital-go-jp/abr-geocoder.git "$work/cli"
[[ $(git -C "$work/cli" rev-parse HEAD) == "$commit" ]]
printf 'build\n' > "$work/cli-stage.txt"
if [[ ! -f "$work/cli-fixture.sql" ]]; then
  docker build -q -f "$work/cli/abrdb/Dockerfile" -t "$project-abrdb" "$work/cli"
fi
docker build -q -f "$work/cli/abrg/Dockerfile" --target dev -t "$project-abrg" "$work/cli"
build_seconds=$SECONDS

printf 'local_db\n' > "$work/cli-stage.txt"
docker network create "$project"
docker run -d --network "$project" --name "$project-db" \
  -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=abrdb postgres:17
for attempt in {1..30}; do
  if docker exec "$project-db" pg_isready -h 127.0.0.1 -U postgres -d abrdb; then break; fi
  sleep 2
done
docker exec "$project-db" pg_isready -h 127.0.0.1 -U postgres -d abrdb

db_args=(--network "$project" -e "DB_HOST=$project-db" -e DB_USER=postgres -e DB_NAME=abrdb
  -e DB_PORT=5432 -e DB_SSLMODE=disable)
abrdb_args=(--rm "${db_args[@]}" --user "$(id -u):$(id -g)" \
  -e HOME=/tmp -e ABRDB_DOWNLOAD_DIR=/downloads -e ABRDB_DOWNLOAD_CONCURRENCY=2 \
  -v "$work/downloads:/downloads" "$project-abrdb")
start=$SECONDS
printf 'seed\n' > "$work/cli-stage.txt"
if [[ -f "$work/cli-fixture.sql" ]]; then
  docker exec -i "$project-db" psql -U postgres -d abrdb -v ON_ERROR_STOP=1 < "$work/cli-fixture.sql"
else
  docker run "${abrdb_args[@]}" init --pref "$((10#$pref))" --category rsdtdsp --pos --yes
  # abrdb requires prefecture-level residential data and its shared prefecture/city lookup masters.
  docker run "${abrdb_args[@]}" import
fi
import_seconds=$((SECONDS - start))

start=$SECONDS
printf 'cache\n' > "$work/cli-stage.txt"
docker run --rm "${db_args[@]}" --user "$(id -u):$(id -g)" \
  -e HOME=/tmp -e ABRG_CACHE_PATH=/cache/abrg.duckdb -e ABRG_CACHE_MEMORY_LIMIT=2GB \
  -v "$work/cache:/cache" "$project-abrg" cache build
cache_seconds=$((SECONDS - start))

start=$SECONDS
printf 'geocode\n' > "$work/cli-stage.txt"
docker run --rm --network none --user "$(id -u):$(id -g)" \
  -e HOME=/tmp -v "$work:/review" "$project-abrg" geocode --cache /review/cache/abrg.duckdb \
  -i /review/cli-input.txt -o /review/cli-result.jsonl -c rsdtdsp -p "$pref" -l 5 -q
printf '{"cli_setup_seconds":%d,"abrdb_import_seconds":%d,"cache_build_seconds":%d,"cli_geocode_seconds":%d}\n' \
  "$build_seconds" "$import_seconds" "$cache_seconds" "$((SECONDS - start))" > "$work/cli-metrics.json"
