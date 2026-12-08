import { fileURLToPath } from "node:url";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import react from "@vitejs/plugin-react";

const rendererRoot = fileURLToPath(new URL("./src/renderer", import.meta.url));
const internalPackages = ["@kripl/core", "@kripl/app-state", "@kripl/context-runtime", "@kripl/local-openai-provider", "@kripl/workspace", "@kripl/terminal", "@kripl/pi-adapter", "@kripl/factory-runtime"];

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin({ exclude: internalPackages })]
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        output: {
          format: "cjs",
          entryFileNames: "[name].cjs"
        }
      }
    }
  },
  renderer: {
    root: rendererRoot,
    plugins: [react()]
  }
});
