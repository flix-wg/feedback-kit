// The script tag build: <script src="/api/feedback/widget.js" data-app="my-app" defer></script>
import { init, open } from "./index";

const script = document.currentScript as HTMLScriptElement | null;
if (!script?.dataset.app) {
  console.error("feedback-kit: load widget.js with a script tag that has data-app");
} else {
  const { app, lang, button, version } = script.dataset;
  const start = () =>
    init({
      endpoint: script.src.replace(/\/widget\.js(\?.*)?$/, ""),
      app,
      lang: lang === "de" || lang === "en" ? lang : undefined,
      button: button !== "false",
      version,
    });
  if (document.body) start();
  else document.addEventListener("DOMContentLoaded", start);
  (window as unknown as { feedbackKit: unknown }).feedbackKit = { open };
}
