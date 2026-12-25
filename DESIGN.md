# Design

A small feedback form that any web app can add in a minute. The entries stay in the app's own database. Working title: feedback-kit.

## Why

Hosted feedback tools send the message, the visitor's IP address and browser details to another company, often in the US. Here nobody but the operator of the app gets anything.

## Parts

```
browser/   the widget, TypeScript, no framework, one file
server/    Python package: endpoint, Postgres storage, container
examples/  plain HTML, React, FastAPI
```

The two parts meet only at the HTTP contract, which is written down as an OpenAPI file. A backend in another language can implement the same contract.

Reading feedback is not part of the package. The table is the interface: it is documented and stable, and any internal tool reads it with its own page and its own rights.

## Setup

One script tag. The server delivers the widget, so there is no outside CDN, and the widget finds its endpoint from its own address:

```html
<script src="/api/feedback/widget.js" data-app="my-app" defer></script>
```

Any element can open the form, with its other `data-feedback-*` attributes as context, so pages need no script of their own:

```html
<button data-feedback="data" data-feedback-paper="42">Something wrong with this paper?</button>
```

Or installed, for apps with a bundler:

```ts
import { init, open } from "feedback-kit";
init({ endpoint: "/api/feedback", app: "my-app" });
open({ kind: "data", context: { paper: "42" } });
```

The server, inside an existing FastAPI app:

```python
app.include_router(router(store, apps={"my-app"}), prefix="/api/feedback")
```

Or on its own, for apps in any language: one container with `DATABASE_URL`, and the allowed apps and origins.

A public CDN such as jsDelivr works too once the package is published, with an integrity hash.

## What is stored

Only what the person sees in the form before sending: app, kind, message, page path without its query, email if they want an answer, and context. Context holds the page title, window width, language and the app's version, the fields the app passes, which the form always shows, and the details the app offers and the person ticks, such as the search text. Both are label and text, so they share one `context` column. Plus an ID, the time and a status.

A signed-in person gets a tick instead of the email field: "You may contact me about this". Only if they tick it does the widget send `contact: true` with the page's cookies, and the server asks the host app, through a callback, for the account of that session and stores its ID. The browser never sends an ID or an address, and the operator finds the address through the account. Without the tick no cookie is sent and no account is looked up. If the session is over, nothing is stored, and the form keeps the text and says to sign in again or send without the tick. Where the accounts are in the same database, the account column refers to them, so deleting an account deletes its feedback.

Never stored or logged: IP address, browser string, referrer, cookies, and the account unless the person ticked it. The account is never logged. The IP address is used in memory only, for the rate limit.

## Rules

- **Truth:** every write is repeated until confirmed. The server answers success only after the entry is committed, and "sent" appears only after that answer. The widget makes an ID for each entry and sends it along; a repeat with the same ID is stored once and gets the same answer, whatever was stored under it before and by whom. On 429 (after its `Retry-After`), 502, 503, 504 and network errors the widget repeats after 1, 2 and 4 seconds, then says it was not sent, keeps the text in the open form and offers "Try again", which sends the same entry with the same ID. Nothing goes into local storage, and there is no broker or background worker.
- **Limits:** request size, field lengths, number of context fields, sends per visitor and per app and day, and one database write at a time, so a slow database never takes more than one of the host's connections. The limits live in the memory of one process. The host app can add its own limiter as a FastAPI dependency of the router.
- **Origins:** pages on the endpoint's own host, and the listed origins of other sites. No cookies are needed or sent, except for the contact tick, which works on the endpoint's own host only.
- **Visitor address:** the host passes a function that finds it, for example from the header its own proxy sets. The default takes the direct peer, never a header a browser could forge.
- **Retention:** 12 months by default, can be changed. Each new entry deletes up to an hour's worth of expired ones, and gives that up rather than the entry if it is slow or locked; the container deletes all of them at start, and a host can call `store.purge()`. No scheduler needed.
- **Notification:** a log line for each entry, and a callback for anything else, such as a webhook. Both get the ID, app and kind, never the content.
- **Storage:** Postgres, in its own schema `feedback`, with one plain SQL file, so the app's own migration tool can run it. The file documents two sets of rights: one for the endpoint (insert, delete expired), one for a tool that reads, sets the status and deletes entries on request, by email address or account.

## Look

Shadow DOM, so styles don't leak in or out. The styles are a constructed stylesheet and the DOM is built without HTML strings, so a policy without `style-src` and with Trusted Types still works. Colours, font and corner radius through CSS variables, light and dark. All texts can be replaced; English and German come with it. Works with keyboard and screen reader and at 320 px. Target: below 10 KB compressed.

## Not in the first version

Screenshots, file uploads, votes, public roadmap, an inbox, replies, error tracking, other databases.

## First users

1. OpenKnowledge web app: feedback button, contact page and "Something wrong with this paper?". Data in the existing Cloud SQL database in the Netherlands.
2. OpenKnowledge DevTool: has its own page for the team, built separately in DevTool, straight on the table.

Own projects get the same package with their own database, so people's data never mixes.
