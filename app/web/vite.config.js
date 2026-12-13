import { defineConfig } from "vite";
import { resolve } from "node:path";

// Two pages: the artist app (index.html) and the client portal (portal.html).
export default defineConfig({
  build: {
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, "index.html"),
        portal: resolve(import.meta.dirname, "portal.html"),
      },
    },
  },
});
