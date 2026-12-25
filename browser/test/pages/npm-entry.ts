import { init, open } from "feedback-kit";

init({
  endpoint: "http://fbk-svc:8000/api/feedback",
  app: "demo",
  button: false,
  kinds: { data: "Wrong paper data", general: "General" },
  // A test signs in by setting this.
  account: () => document.body.hasAttribute("data-signed-in"),
});
document.getElementById("report")!.addEventListener("click", () =>
  open({ kind: "data", context: { "Paper ID": "42" }, details: { search: "graph networks" } }),
);
