"""A FastAPI app with feedback. Run: DATABASE_URL=postgresql+asyncpg://... uvicorn main:app"""

import os

from fastapi import FastAPI
from fastapi.responses import HTMLResponse
from sqlalchemy.ext.asyncio import create_async_engine

from feedback_kit import Store, router

# The app's own engine. Feedback uses at most one of its connections at a time.
engine = create_async_engine(os.environ["DATABASE_URL"], pool_size=5)
app = FastAPI()
app.include_router(router(Store(engine), apps={"demo"}), prefix="/api/feedback")

CSP = (
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; "
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'; "
    "require-trusted-types-for 'script'"
)
PAGE = """<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>feedback-kit with FastAPI</title>
    <script src="/api/feedback/widget.js" data-app="demo" defer></script>
  </head>
  <body>
    <h1>Paper 42</h1>
    <button type="button" data-feedback="problem" data-feedback-paper="42">
      Something wrong with this paper?
    </button>
  </body>
</html>
"""


@app.get("/", response_class=HTMLResponse)
async def home() -> HTMLResponse:
    return HTMLResponse(PAGE, headers={"Content-Security-Policy": CSP})
