#!/usr/bin/env bash
# Only the disposable GitHub Actions service, never a deployment. Do not trace.
set -euo pipefail
umask 077
work="$RUNNER_TEMP/platform-pg"; mkdir -m 700 "$work"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext subjectAltName=DNS:localhost,IP:127.0.0.1 -keyout "$work/server.key" -out "$work/ca.crt" >/dev/null 2>&1
for file in server.key ca.crt; do docker cp "$work/$file" "$CONTAINER:/var/lib/postgresql/data/$file" >/dev/null; done
docker exec -u root "$CONTAINER" chown postgres:postgres /var/lib/postgresql/data/{server.key,ca.crt}
pw=$(openssl rand -hex 32)
printf "ALTER ROLE fixture_admin PASSWORD '%s';\n" "$pw" | docker exec -i -u postgres "$CONTAINER" psql -Xq -U fixture_admin -d postgres -v ON_ERROR_STOP=1 >/dev/null 2>&1
docker exec -u postgres "$CONTAINER" bash -ec 'cd "$PGDATA"; chmod 600 server.key; printf "\nssl=on\nssl_cert_file=\x27ca.crt\x27\nssl_key_file=\x27server.key\x27\n" >> postgresql.conf; printf "local all all scram-sha-256\nhostssl all all all scram-sha-256\n" > pg_hba.conf; pg_ctl reload' >/dev/null
printf 'export PLATFORM_TEST_ADMIN_URL=postgresql://fixture_admin:%s@localhost:55486/postgres\nexport PLATFORM_DB_CA_FILE=%q\n' "$pw" "$work/ca.crt" > "$work/env"
unset pw
