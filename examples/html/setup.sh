#!/bin/sh
# Runs once when the database is created. In production, the endpoint gets its own password.
set -e
psql -v ON_ERROR_STOP=1 -U postgres -d feedback <<'SQL'
CREATE ROLE feedback_writer NOLOGIN;
CREATE ROLE feedback_reader NOLOGIN;
CREATE SCHEMA feedback;
\i /schema.sql
CREATE ROLE endpoint LOGIN PASSWORD 'endpoint' IN ROLE feedback_writer;
SQL
