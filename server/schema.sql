-- feedback-kit storage, for Postgres 13 or later.
--
-- Once, as a user who may create roles and schemas:
--
--   CREATE ROLE feedback_writer NOLOGIN;
--   CREATE ROLE feedback_reader NOLOGIN;
--   CREATE SCHEMA feedback AUTHORIZATION <the role that runs migrations>;
--   GRANT feedback_writer TO <the endpoint's database user>;
--   GRANT feedback_reader TO <the reading tool's database user>;
--
-- Then run this file as the owner of the schema, with your migration tool or psql.

CREATE TABLE feedback.entries
(
    id uuid PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    app text NOT NULL CHECK (app ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
    kind text NOT NULL CHECK (kind ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
    message text NOT NULL CHECK (char_length(message) BETWEEN 1 AND 4000),
    -- Path only, without query or fragment. Empty if the page was not sent.
    page text NOT NULL DEFAULT '' CHECK (char_length(page) <= 500),
    -- Label to text, exactly as the form showed it: fields from the app and details the person ticked.
    context jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(context) = 'object'),
    -- Only if the person wants an answer.
    email text CHECK (char_length(email) <= 254),
    -- Only if a signed-in person ticked that they may be contacted through their account. Where
    -- the app keeps accounts in the same database, make this a reference with ON DELETE CASCADE.
    account text CHECK (char_length(account) <= 200),
    status text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'read', 'done'))
);

CREATE INDEX entries_created_at ON feedback.entries (created_at);
CREATE INDEX entries_app_created_at ON feedback.entries (app, created_at DESC);
CREATE INDEX entries_account ON feedback.entries (account) WHERE account IS NOT NULL;

-- The endpoint adds entries and deletes expired ones. It cannot read what people wrote.
GRANT USAGE ON SCHEMA feedback TO feedback_writer;
GRANT INSERT (id, app, kind, message, page, context, email, account), SELECT (created_at), DELETE
    ON feedback.entries TO feedback_writer;

-- A reading tool lists entries, sets their status and deletes them, also on request:
--   DELETE FROM feedback.entries WHERE lower(email) = lower($1) OR account = $2;
-- It should hide or delete entries older than the endpoint's retention.
GRANT USAGE ON SCHEMA feedback TO feedback_reader;
GRANT SELECT, UPDATE (status), DELETE ON feedback.entries TO feedback_reader;
