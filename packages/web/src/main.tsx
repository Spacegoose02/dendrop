import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { loadAppearance, setAppearance } from "@dendrop/theme";
import "@dendrop/theme/tokens.css";
import "./styles.css";
import "./mobile.css";
import { App } from "./App.tsx";

// Apply the saved theme and icon before the first render so there is no flash of the default.
setAppearance(loadAppearance());

// In browsers, the service worker keeps the app on the device so the next start doesn't wait on
// the network (see public/sw.js). The phone and PC apps load the page their own way.
const inNativeApp = !!(window as { Capacitor?: unknown; dendrop?: unknown }).Capacitor || !!(window as { dendrop?: unknown }).dendrop;
if (import.meta.env.PROD && "serviceWorker" in navigator && window.isSecureContext && !inNativeApp) {
  addEventListener("load", () => void navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {}));
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
