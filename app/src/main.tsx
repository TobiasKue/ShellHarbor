import { createRoot } from "react-dom/client";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";

async function start() {
  // In a plain browser (UI review), fake the backend.
  if (import.meta.env.DEV && !("__TAURI_INTERNALS__" in window)) {
    (await import("./devmock")).installDevMock();
  }
  const { App } = await import("./App");
  createRoot(document.getElementById("root")!).render(<App />);
}

void start();
