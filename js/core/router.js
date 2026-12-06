/** Canonical route paths supported by the application shell. */
export const DEFAULT_ROUTE = "/dashboard";
export const ROUTES = Object.freeze([
  "/dashboard",
  "/tasks",
  "/habits",
  "/goals",
  "/notes",
  "/finance",
  "/projects",
  "/settings",
]);

const VALID_ROUTES = new Set(ROUTES);

function failure(code, message, details = {}) {
  return { ok: false, ...details, error: { code, message } };
}

function normalizePath(path) {
  if (typeof path !== "string") {
    return null;
  }

  let normalizedPath = path.trim();
  if (normalizedPath.startsWith("#")) {
    normalizedPath = normalizedPath.slice(1);
  }
  if (!normalizedPath.startsWith("/")) {
    normalizedPath = `/${normalizedPath}`;
  }
  if (normalizedPath.length > 1) {
    normalizedPath = normalizedPath.replace(/\/+$/, "");
  }

  return normalizedPath === "/" ? DEFAULT_ROUTE : normalizedPath;
}

/**
 * Create a hash-based router. A Window-compatible object may be injected for
 * deterministic tests; application code uses the browser window by default.
 */
export function createRouter({
  window: browserWindow = globalThis.window,
  onNotFound: initialNotFoundHandler,
  onError: errorHandler,
} = {}) {
  const routeHandlers = new Map();
  let started = false;
  let currentRoute = null;
  let notFoundHandler = initialNotFoundHandler;

  function readLocationPath() {
    const hash = browserWindow?.location?.hash;
    if (!hash || hash === "#") {
      return DEFAULT_ROUTE;
    }

    return normalizePath(hash) ?? hash;
  }

  function getCurrentRoute() {
    return currentRoute ?? readLocationPath();
  }

  function notFound(path = readLocationPath()) {
    currentRoute = path;

    if (typeof notFoundHandler === "function") {
      try {
        notFoundHandler(path);
      } catch (error) {
        reportError(error, path);
      }
    }

    return failure("ROUTE_NOT_FOUND", `Không tìm thấy route "${path}".`, {
      path,
      notFound: true,
    });
  }

  function reportError(error, path) {
    if (typeof errorHandler === "function") {
      try {
        errorHandler(error, path);
      } catch {
        // An error-reporting callback must not break route dispatch.
      }
    }
  }

  function dispatch() {
    const path = readLocationPath();
    currentRoute = path;

    if (!VALID_ROUTES.has(path)) {
      return notFound(path);
    }

    const handler = routeHandlers.get(path);
    if (typeof handler !== "function") {
      return notFound(path);
    }

    try {
      handler({ path });
      return { ok: true, path };
    } catch (error) {
      reportError(error, path);
      return failure("ROUTE_HANDLER_FAILED", `Không thể hiển thị route "${path}".`, {
        path,
      });
    }
  }

  function handleHashChange() {
    dispatch();
  }

  function navigate(path) {
    const normalizedPath = normalizePath(path);
    if (!normalizedPath) {
      return failure("INVALID_PATH", "Đường dẫn route phải là chuỗi hợp lệ.");
    }
    if (!browserWindow?.location) {
      return failure("ROUTER_UNAVAILABLE", "Không thể truy cập URL của trình duyệt.");
    }

    const targetHash = `#${normalizedPath}`;
    try {
      if (browserWindow.location.hash === targetHash) {
        return dispatch();
      }

      browserWindow.location.hash = targetHash;
      return { ok: true, path: normalizedPath };
    } catch {
      return failure("NAVIGATION_FAILED", `Không thể điều hướng đến "${normalizedPath}".`, {
        path: normalizedPath,
      });
    }
  }

  function registerRoute(path, handler) {
    const normalizedPath = normalizePath(path);
    if (!normalizedPath || !VALID_ROUTES.has(normalizedPath)) {
      return failure("INVALID_ROUTE", `Route "${path}" không nằm trong danh sách cho phép.`);
    }
    if (typeof handler !== "function") {
      return failure("INVALID_HANDLER", "Route handler phải là một hàm.");
    }

    routeHandlers.set(normalizedPath, handler);
    return { ok: true, path: normalizedPath };
  }

  function setNotFoundHandler(handler) {
    if (typeof handler !== "function") {
      return failure("INVALID_HANDLER", "notFound handler phải là một hàm.");
    }

    notFoundHandler = handler;
    return { ok: true };
  }

  function start() {
    if (started) {
      return { ok: true, started: false, path: getCurrentRoute() };
    }
    if (
      !browserWindow?.location ||
      typeof browserWindow.addEventListener !== "function" ||
      typeof browserWindow.removeEventListener !== "function"
    ) {
      return failure("ROUTER_UNAVAILABLE", "Môi trường hiện tại không hỗ trợ hash routing.");
    }

    try {
      browserWindow.addEventListener("hashchange", handleHashChange);
      started = true;

      if ((!browserWindow.location.hash || browserWindow.location.hash === "#") &&
          typeof browserWindow.history?.replaceState === "function") {
        const { pathname = "", search = "" } = browserWindow.location;
        browserWindow.history.replaceState(
          null,
          "",
          `${pathname}${search}#${DEFAULT_ROUTE}`,
        );
      }

      const result = dispatch();
      return result.ok
        ? { ok: true, started: true, path: result.path }
        : { ...result, started: true };
    } catch {
      if (started) {
        browserWindow.removeEventListener("hashchange", handleHashChange);
        started = false;
      }
      return failure("ROUTER_START_FAILED", "Không thể khởi động Hash Router.");
    }
  }

  function stop() {
    if (!started) {
      return { ok: true, stopped: false };
    }

    try {
      browserWindow.removeEventListener("hashchange", handleHashChange);
      started = false;
      return { ok: true, stopped: true };
    } catch {
      return failure("ROUTER_STOP_FAILED", "Không thể dừng Hash Router.");
    }
  }

  return {
    navigate,
    getCurrentRoute,
    registerRoute,
    setNotFoundHandler,
    start,
    stop,
    notFound,
  };
}

/** Shared browser router. Routes are registered by the navigation module. */
export const router = createRouter();
