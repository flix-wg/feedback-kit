import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The endpoint runs on the FastAPI example or the container, at port 8000.
export default defineConfig({
  plugins: [react()],
  server: { proxy: { "/api/feedback": "http://127.0.0.1:8000" } },
});
