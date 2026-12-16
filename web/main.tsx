import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { MOBILE_QUERY } from "./mobile-nav.ts";
import { inNativeApp } from "./native-bridge.ts";
import { startUiUsage, trackUi } from "./ui-usage.ts";
import { trackVisualViewport } from "./visual-viewport.ts";
import "./styles.css";
// One partial per area, after the base sheet so each can override it (tokens and primitives stay in styles.css).
import "./styles/nav.css";
import "./styles/channel.css";
import "./styles/thread.css";
import "./styles/overlays.css";
import "./styles/terminal.css";
import "./styles/task-views.css";
import "./styles/needs-you.css";
import "./styles/setup-flows.css";
import "./styles/agent-actions.css";
import "./styles/supervision.css";
import "./styles/job-status.css";

// Modals follow the on-screen keyboard (a touch keyboard shrinks only the visual viewport).
trackVisualViewport();

// The local UI usage counter (docs/ui-usage.md) sends its counts to this Mac's server; where the UI runs counts once.
startUiUsage();
trackUi(inNativeApp() ? "screen.app.native" : "screen.app.browser");
if (window.matchMedia?.(MOBILE_QUERY).matches) trackUi("screen.app.phone");

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
