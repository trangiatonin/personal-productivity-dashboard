import { initializeDashboard } from "../modules/dashboard.js";
import { registerNavigationRoutes } from "../modules/navigation.js";
import { initializeThemeToggle } from "../modules/theme.js";
import { router } from "./router.js";
import { onDomReady } from "../utils/dom.js";

let initializationScheduled = false;

/** Start application modules after the document can be safely accessed. */
export function initializeApp() {
  if (initializationScheduled) {
    return;
  }
  initializationScheduled = true;

  onDomReady(() => {
    initializeDashboard();
    initializeThemeToggle();

    const navigation = registerNavigationRoutes(router);
    router.setNotFoundHandler(navigation.renderNotFound);
    router.start();
  });
}
