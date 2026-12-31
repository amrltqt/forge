#!/bin/sh
set -eu
umask 077
for instance in staging production; do
  password=$(cat /proc/sys/kernel/random/uuid)
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<SQL
CREATE ROLE runhook_$instance LOGIN PASSWORD '$password';
CREATE DATABASE $instance OWNER runhook_$instance;
REVOKE CONNECT ON DATABASE $instance FROM PUBLIC;
GRANT CONNECT ON DATABASE $instance TO runhook_$instance;
SQL
  printf 'postgres://runhook_%s:%s@postgres:5432/%s\n' "$instance" "$password" "$instance" > "/credentials/$instance"
done
