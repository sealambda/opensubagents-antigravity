// SPDX-License-Identifier: MPL-2.0
/// <reference types="vite/client" />
import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import opencodeDarkUrl from "../../assets/opencode-logo-dark.svg";
import opencodeLightUrl from "../../assets/opencode-logo-light.svg";
import sealambdaDarkUrl from "../../assets/sealambda-logo-dark.svg";
import sealambdaLightUrl from "../../assets/sealambda-logo-light.svg";
import { SERVER_VERSION } from "../shared/constants.js";
import { createAppController, report } from "./controller.js";

function byID(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error(`app.html has no #${id} element`);
  return element;
}

/** Change notifications carry only the fields that changed. */
function applyHostContext({ theme, styles }: McpUiHostContext): void {
  if (theme) {
    applyDocumentTheme(theme);
    controller.setTheme(theme);
  }
  if (styles?.variables) applyHostStyleVariables(styles.variables);
  if (styles?.css?.fonts) applyHostFonts(styles.css.fonts);
}

// `autoResize` would start an observer inside `connect` that teardown could not disconnect.
const app = new App(
  { name: "opensubagents-antigravity-ui", version: SERVER_VERSION },
  {},
  { autoResize: false },
);
// Listeners go on before `connect`, so no early notification is missed.
const controller = createAppController(
  app,
  byID("app-root"),
  {
    light: { opencode: opencodeLightUrl, sealambda: sealambdaLightUrl },
    dark: { opencode: opencodeDarkUrl, sealambda: sealambdaDarkUrl },
  },
  { status: byID("live-status"), alert: byID("live-alert") },
);
app.addEventListener("hostcontextchanged", applyHostContext);
let disposed = false;
let stopSizeNotifications: (() => void) | undefined;
app.onteardown = () => {
  disposed = true;
  app.removeEventListener("hostcontextchanged", applyHostContext);
  app.onteardown = undefined;
  stopSizeNotifications?.();
  controller.dispose();
  return {};
};

try {
  await app.connect();
  // The host may have torn the view down while it was connecting.
  if (!disposed) {
    stopSizeNotifications = app.setupSizeChangedNotifications();
    applyHostContext(app.getHostContext() ?? {});
    controller.connected();
  }
} catch (error) {
  if (!disposed) report("host_connect_failed");
  controller.connectionFailed(error);
}
