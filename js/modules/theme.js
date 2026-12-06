const THEME_ATTRIBUTE = "data-theme";
const initializedToggles = new WeakSet();

/** Attach the in-memory light/dark theme switch to the application shell. */
export function initializeThemeToggle() {
  const toggle = document.querySelector("[data-theme-toggle]");
  const label = document.querySelector("[data-theme-label]");

  if (!toggle || !label) {
    return;
  }
  if (initializedToggles.has(toggle)) {
    return;
  }

  const root = document.documentElement;

  function updateTheme(isDark) {
    root.setAttribute(THEME_ATTRIBUTE, isDark ? "dark" : "light");
    toggle.setAttribute("aria-pressed", String(isDark));
    toggle.setAttribute(
      "aria-label",
      isDark ? "Chuyển sang giao diện sáng" : "Chuyển sang giao diện tối",
    );
    label.textContent = isDark ? "Giao diện tối" : "Giao diện sáng";
  }

  toggle.addEventListener("click", () => {
    updateTheme(root.getAttribute(THEME_ATTRIBUTE) !== "dark");
  });
  initializedToggles.add(toggle);
}
