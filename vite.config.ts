import { defineConfig } from "vite";

// The phone app, served by the relay (relay/public).
export default defineConfig({
  root: "web/cloud",
  publicDir: "../public",
  build: { outDir: "../../relay/public", emptyOutDir: true, sourcemap: false },
});
