#!/usr/bin/env bash
# Local PostgreSQL 16 cluster for development and integration tests (no Docker needed).
# Usage: scripts/dev-db.sh start|stop|status|reset
set -euo pipefail
PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
PGDATA="${AICC_DEV_PGDATA:-/var/lib/postgresql/aicc-dev}"
PGPORT="${AICC_DEV_PGPORT:-54329}"
DB_USER="${AICC_DEV_DB_USER:-aicc}"
DB_PASS="${AICC_DEV_DB_PASSWORD:-aicc_dev_password}"
RUN_AS=(); [ "$(id -u)" = "0" ] && RUN_AS=(runuser -u postgres --)

pgctl() { "${RUN_AS[@]}" "$PG_BIN/pg_ctl" -D "$PGDATA" "$@"; }
psql_admin() { "${RUN_AS[@]}" "$PG_BIN/psql" -h 127.0.0.1 -p "$PGPORT" -U postgres -v ON_ERROR_STOP=1 -qtA "$@"; }

init() {
  if [ ! -s "$PGDATA/PG_VERSION" ]; then
    mkdir -p "$PGDATA"; [ "$(id -u)" = "0" ] && chown postgres:postgres "$PGDATA"
    "${RUN_AS[@]}" "$PG_BIN/initdb" -D "$PGDATA" -U postgres --auth-local=trust --auth-host=scram-sha-256 -E UTF8 >/dev/null
    # trust for the local postgres superuser over TCP on loopback only (dev cluster), password for app users
    sed -i '1i host all postgres 127.0.0.1/32 trust' "$PGDATA/pg_hba.conf"
  fi
}

start() {
  init
  if ! pgctl status >/dev/null 2>&1; then
    pgctl -l "$PGDATA/server.log" -o "-p $PGPORT -k /tmp -c listen_addresses=127.0.0.1" -w start >/dev/null
  fi
  psql_admin -d postgres -c "DO \$\$BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='$DB_USER') THEN CREATE ROLE $DB_USER LOGIN CREATEDB PASSWORD '$DB_PASS'; END IF; END\$\$;"
  for db in aicc aicc_test; do
    [ "$(psql_admin -d postgres -c "SELECT 1 FROM pg_database WHERE datname='$db'")" = "1" ] || psql_admin -d postgres -c "CREATE DATABASE $db OWNER $DB_USER"
  done
  echo "PostgreSQL running on 127.0.0.1:$PGPORT"
  echo "DATABASE_URL=postgres://$DB_USER:$DB_PASS@127.0.0.1:$PGPORT/aicc"
  echo "TEST_DATABASE_URL=postgres://$DB_USER:$DB_PASS@127.0.0.1:$PGPORT/aicc_test"
}

case "${1:-start}" in
  start) start ;;
  stop) pgctl -m fast stop ;;
  status) pgctl status ;;
  reset) pgctl -m fast stop || true; rm -rf "$PGDATA"; start ;;
  *) echo "usage: $0 start|stop|status|reset" >&2; exit 2 ;;
esac
