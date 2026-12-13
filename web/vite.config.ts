import { defineConfig } from "vite";

export default defineConfig({
  optimizeDeps: {
    exclude: ["unkernel", "unkernel/web"],
  },
  build: {
    target: "es2022",
  },
});
