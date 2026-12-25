import { init, open } from "feedback-kit";
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";

function Paper({ id, search }: { id: string; search: string }) {
  return (
    <article>
      <h1>Paper {id}</h1>
      <button
        type="button"
        onClick={() => open({ kind: "data", context: { "Paper ID": id }, details: { Search: search } })}
      >
        Something wrong with this paper?
      </button>
    </article>
  );
}

function App() {
  useEffect(() => {
    init({
      endpoint: "/api/feedback",
      app: "demo",
      kinds: { general: "General", data: "Wrong paper data", problem: "Something doesn’t work" },
    });
  }, []);
  return <Paper id="42" search="graph neural networks" />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
