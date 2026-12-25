# feedback-kit

A small feedback form for any web app. Entries go to the app's own Postgres database and to nobody
else. The widget is about 4 KB compressed, needs no inline script or style, and works with a strict
Content-Security-Policy.

See [DESIGN.md](DESIGN.md) for what it does and why, and [openapi.yaml](openapi.yaml) for the HTTP
contract.

## Try it

With Docker:

```sh
docker compose -f examples/html/compose.yaml up --build
```

Open <http://localhost:8080>, send feedback, and look at it:

```sh
docker compose -f examples/html/compose.yaml exec db psql -U postgres -d feedback -c 'TABLE feedback.entries'
```

## Add it to a FastAPI app

1. Build the wheel and the npm package into `dist/` (needs Docker): `./scripts/build.sh`. Then
   `pip install dist/feedback_kit-0.1.0-py3-none-any.whl`. It needs FastAPI and SQLAlchemy and
   uses your async engine, for example with asyncpg.
2. Create the schema. As a user who may create roles, once:

   ```sql
   CREATE ROLE feedback_writer NOLOGIN;
   CREATE ROLE feedback_reader NOLOGIN;
   CREATE SCHEMA feedback AUTHORIZATION migrator;  -- whoever runs your migrations
   GRANT feedback_writer TO app_user;              -- the app's database user
   ```

   Then run [server/schema.sql](server/schema.sql) as a migration.
3. Mount the router:

   ```python
   from feedback_kit import Store, router

   app.include_router(router(Store(engine), apps={"my-app"}), prefix="/api/feedback")
   ```

4. Add the script to your pages:

   ```html
   <script src="/api/feedback/widget.js" data-app="my-app" defer></script>
   ```

[examples/fastapi/main.py](examples/fastapi/main.py) is a whole app.

## Or run the container, for any language

```sh
docker build -f server/Dockerfile -t feedback-kit .
docker run -e DATABASE_URL=postgresql://user:password@host/db -e FEEDBACK_APPS=my-app -p 8000:8000 feedback-kit
```

| Variable | |
| --- | --- |
| `DATABASE_URL` | Postgres, as a user in `feedback_writer` |
| `FEEDBACK_APPS` | Allowed apps, comma separated |
| `FEEDBACK_ORIGINS` | Pages on other origins that may send, such as `https://example.org`. Pages on the endpoint's own host always may |
| `FEEDBACK_RETENTION_DAYS` | Default 365 |
| `FEEDBACK_PER_DAY` | Entries per app and UTC day, default 1000 |
| `FORWARDED_ALLOW_IPS` | Proxies whose `X-Forwarded-For` counts. Default: none from outside the container |

It serves `/api/feedback` and `/api/feedback/widget.js`. Route that path to it from your proxy, or
load the script from its own origin and list your site in `FEEDBACK_ORIGINS`.

## The widget

The script tag adds a Feedback button. `data-lang="de"` or `"en"` sets the language, otherwise it
follows `<html lang>`; `data-button="false"` leaves the button out; `data-version` is your app's
version or build, sent with every entry; `data-endpoint` sets the endpoint when the script is
served from elsewhere, such as a CDN. Any element can open the form,
and its other `data-feedback-*` attributes become context that the form shows and sends:

```html
<button data-feedback="problem" data-feedback-paper="42">Something wrong with this paper?</button>
```

With a bundler, `cd browser && npm run build`, then install `browser/` (see
[examples/react](examples/react/src/main.tsx)):

```ts
import { init, open } from "feedback-kit";

init({ endpoint: "/api/feedback", app: "my-app", kinds: { general: "General", data: "Wrong data" } });
open({ kind: "data", context: { "Paper ID": "42" }, details: { Search: query } });
```

`context` is always shown and sent. `details` get a checkbox and are sent only if ticked. `texts`
replaces any text, `lang` picks English or German, `button: false` leaves the button out,
`version` is sent with every entry. The form also sends, and shows, the page title, the window
width and the browser's language, as `title`, `width` and `language` in `context`, unless your
context sets those keys. Your fields come first; the form sends at most ten and cuts long values,
always as the preview shows them.
`window.feedbackKit.open` does the same for the script tag.

Colours follow the system's light or dark mode. To match your app, set any of these on `:root`
or on your dark theme: `--fk-bg`, `--fk-fg`, `--fk-muted`, `--fk-line`, `--fk-soft`,
`--fk-accent`, `--fk-on-accent`, `--fk-error`, `--fk-radius`, `--fk-font`, and `--fk-right`,
`--fk-bottom`, `--fk-z` for the button.

## What is stored, and who can see it

One row in `feedback.entries` per entry: app, kind, message, page path without its query,
context (with page title, window width, language and your version), email if given, time and
status. Never the IP address, browser string, referrer, cookies or account. The IP address is only kept in memory, for the limits.

- `feedback_writer` adds entries and deletes expired ones. It cannot read them.
- `feedback_reader` is for your own tool: it reads, sets `status` (`new`, `read`, `done`) and
  deletes, also on request: `DELETE FROM feedback.entries WHERE lower(email) = lower($1)`.

Anyone can send anything the endpoint accepts, not only through the form. In your reading tool,
show every field as text, never as HTML or Markdown; link `page` only as a path on your own site;
build a `mailto:` link with `encodeURIComponent`; and in a spreadsheet export, guard cells that
start with `=`, `+`, `-` or `@`.

Logs and error answers never contain what people wrote: a log line has the ID, app and kind, and a
database error only its type.

## Limits

Each visitor may send 5 at once, then one every 6 minutes. Each app may store `per_day` entries per
UTC day. A request may be 32 KB, a message 4000 characters, with up to 10 context fields. One entry
is written at a time, waiting up to 3 seconds, so a slow database holds at most one of your
connections. These limits live in the memory of each process.

The visitor is the direct peer by default. Behind a proxy, pass a function that reads what your proxy
sets, and never a header that browsers can send through it:

```python
router(store, apps={"my-app"}, client=lambda request: request.headers.get("cf-connecting-ip", ""))
```

For your own limiter, add it as a dependency: `include_router(..., dependencies=[Depends(limit)])`.
`notify=` takes an async callback for each stored entry, with its ID, app and kind. It runs after
the answer that stored the entry; if that answer timed out after the commit, the repeat finds the
entry stored and no callback runs.

## Content-Security-Policy

Same origin: `script-src 'self'; connect-src 'self'`. From another origin, add that origin to both.
No `style-src` is needed, and it works with `require-trusted-types-for 'script'`.

## Development

`./scripts/test.sh` runs every check in containers: types and lint, the server against Postgres,
the widget in Chromium (light and dark, 320 and 1280 px, strict CSP), the wheel, the npm package,
the container and the compose example.
