-- DBA, once per installation. No secrets in this file. Set SCRAM passwords
-- interactively via psql's \password, or a managed secret provisioning path.
-- Supabase supplies anon/authenticated/service_role. Vanilla PostgreSQL: create
-- these three as NOLOGIN fixture roles before migrating (see tests/cluster.js).
CREATE ROLE platform_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT 12;
CREATE ROLE platform_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT CONNECTION LIMIT 3;
GRANT platform_app TO platform_migrator;
ALTER ROLE platform_app SET search_path = pg_catalog, platform;
ALTER ROLE platform_app SET timezone = 'UTC';
ALTER ROLE platform_app SET statement_timeout = '10s';
ALTER ROLE platform_app SET idle_in_transaction_session_timeout = '15s';
ALTER ROLE platform_migrator SET search_path = pg_catalog, platform;
ALTER ROLE platform_migrator SET timezone = 'UTC';
-- Apply per database as DBA (use a dedicated database/project; see runbook).
-- REVOKE TEMPORARY, CREATE ON DATABASE <database> FROM PUBLIC;
-- REVOKE CREATE ON SCHEMA public FROM PUBLIC;
-- GRANT CONNECT, CREATE ON DATABASE <database> TO platform_migrator;
