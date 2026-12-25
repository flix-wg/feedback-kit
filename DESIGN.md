# Design

A small feedback form that any web app can add in a minute. The entries stay in the app's own database. Working title: feedback-kit.

## Why

Hosted feedback tools send the message, the visitor's IP address and browser details to another company, often in the US. Here nobody but the operator of the app gets anything.

## Parts

```
browser/   the widget, TypeScript, no framework, one file
server/    Python package: public endpoint, inbox API, Postgres storage, container
inbox/     the page where the team reads feedback, a second web component
examples/  plain HTML, React, FastAPI
```

The parts meet only at the HTTP contract, which is written down as an OpenAPI file. A backend in another language can implement the same contract.

## Setup

One script tag. The server delivers the widget, so there is no outside CDN, and the widget finds its endpoint from its own address:

```html
<script src="/api/feedback/widget.js" data-app="my-app" defer></script>
```

Or installed, for apps with a bundler:

```ts
import { init, open } from "feedback-kit";
init({ endpoint: "/api/feedback", app: "my-app" });
open({ kind: "data", context: { paper: "42" } });
```

The server, inside an existing FastAPI app:

```python
app.include_router(public_router(store, apps={"my-app"}), prefix="/api/feedback")
app.include_router(inbox_router(store, authorize=team_only), prefix="/internal/feedback")
```

Or on its own, for apps in any language: one container with `DATABASE_URL`, the allowed apps and origins, and an inbox token.

A public CDN such as jsDelivr works too once the package is published, with an integrity hash.

## What is stored

Only what the person sees in the form before sending: app, kind, message, page path without its query, context fields the app passes (shown in the form), email if they want an answer, and extra details that the app offers and the person ticks, such as the search text. Plus an ID, the time and a status.

Never stored or logged: IP address, browser string, referrer, cookies, account ID. The IP address is used in memory only, for the rate limit.

## Rules

- **Truth:** "sent" appears only after the server has stored the entry. If sending fails, the text stays.
- **Limits:** request size, field lengths, number of context fields, sends per visitor and per app and day. The host app can plug in its own limiter.
- **Origins:** only the listed ones. No cookies are needed or sent.
- **Inbox:** `authorize` is required, there is no open default. Text is shown as text, never as HTML. The team can list, filter, mark as done, delete one entry and delete everything from one email address.
- **Retention:** 12 months by default, can be changed. Expired entries are deleted at start, on each new entry and when the inbox is opened. No scheduler needed.
- **Notification:** a callback, a log line or a webhook, always without content.
- **Storage:** Postgres, in its own schema `feedback`, with one plain SQL file, so the app's own migration tool can run it. Separate minimal rights for sending (insert only) and for the inbox.

## Look

Shadow DOM, so styles don't leak in or out. Colours, font and corner radius through CSS variables, light and dark. All texts can be replaced; English and German come with it. Works with keyboard and screen reader and at 320 px. Target: below 10 KB compressed.

## Not in the first version

Screenshots, file uploads, votes, public roadmap, replies from the inbox, error tracking, other databases.

## First users

1. OpenKnowledge web app: feedback button, contact page and "Something wrong with this paper?". Data in the existing Cloud SQL database in the Netherlands.
2. OpenKnowledge DevTool: the inbox page for the team, and the button.

Own projects get the same package with their own database, so people's data never mixes.
