import { getCurrentWindow } from "@tauri-apps/api/window";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./index.css";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(<App />);

// Reveal the window only after the first React frame is painted to prevent cold-start black flash.
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    const win = getCurrentWindow();
    void win.show().then(() => win.setFocus()).catch(() => {});
  });
});
