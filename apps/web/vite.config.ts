import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, historyApiFallback: true },
  // browserWasmWorker.ts (issue #177) is bundled as an ES module worker.
  worker: { format: "es" },
});
