(() => {
  const currentYear = new Date().getFullYear();
  document.querySelectorAll("[data-current-year]").forEach((element) => {
    element.textContent = currentYear;
  });

  const themes = new Set(["light", "dark", "grey", "sunset"]);
  const selector = document.getElementById("theme-select");
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  let savedTheme = "dark";

  try {
    const storedTheme = localStorage.getItem("zaptransfer-theme");
    if (themes.has(storedTheme)) savedTheme = storedTheme;
  } catch {}

  function applyTheme(theme) {
    if (!themes.has(theme)) return;
    document.documentElement.dataset.theme = theme;
    if (selector) selector.value = theme;
    if (metaTheme) metaTheme.content = theme === "dark" ? "#111817" : theme === "grey" ? "#101113" : theme === "sunset" ? "#170e1b" : "#edf3ef";
    try { localStorage.setItem("zaptransfer-theme", theme); } catch {}
  }

  applyTheme(savedTheme);
  selector?.addEventListener("change", () => applyTheme(selector.value));

  document.querySelectorAll(".site-menu").forEach((menu) => {
    const options = Array.from(menu.querySelectorAll(".help-link, .theme-picker"));
    if (!options.length) return;

    const indicator = document.createElement("span");
    indicator.className = "menu-glass-indicator";
    indicator.setAttribute("aria-hidden", "true");
    menu.prepend(indicator);

    const currentPath = window.location.pathname.toLowerCase().replace(/\/$/, "/index.html");
    const activeOption = options.find((option) => {
      if (!option.matches(".help-link")) return false;
      const optionPath = new URL(option.href, window.location.href).pathname.toLowerCase().replace(/\/$/, "/index.html");
      return optionPath === currentPath;
    }) || options[0];

    activeOption.setAttribute("aria-current", "page");

    let activeTarget = activeOption;
    const placeIndicator = (target) => {
      const menuBounds = menu.getBoundingClientRect();
      const targetBounds = target.getBoundingClientRect();
      indicator.style.width = `${targetBounds.width}px`;
      indicator.style.height = `${targetBounds.height}px`;
      indicator.style.setProperty("--glass-x", `${targetBounds.left - menuBounds.left - menu.clientLeft}px`);
      indicator.style.setProperty("--glass-y", `${targetBounds.top - menuBounds.top - menu.clientTop}px`);
      activeTarget = target;
    };

    options.forEach((option) => {
      option.addEventListener("pointerenter", () => placeIndicator(option));
      option.addEventListener("focus", () => placeIndicator(option));
    });
    menu.addEventListener("pointerleave", () => placeIndicator(activeOption));
    menu.addEventListener("focusout", (event) => {
      if (!menu.contains(event.relatedTarget)) placeIndicator(activeOption);
    });

    placeIndicator(activeTarget);
    requestAnimationFrame(() => menu.classList.add("has-glass-indicator"));
    window.addEventListener("resize", () => placeIndicator(activeTarget));
  });

  document.querySelectorAll(".tabs").forEach((tabs) => {
    const options = Array.from(tabs.querySelectorAll(".tab"));
    if (!options.length) return;

    const indicator = document.createElement("span");
    indicator.className = "menu-glass-indicator";
    indicator.setAttribute("aria-hidden", "true");
    tabs.prepend(indicator);

    const getActiveOption = () => tabs.querySelector(".tab.active") || options[0];
    let activeTarget = getActiveOption();
    const placeIndicator = (target) => {
      const tabsBounds = tabs.getBoundingClientRect();
      const targetBounds = target.getBoundingClientRect();
      indicator.style.width = `${targetBounds.width}px`;
      indicator.style.height = `${targetBounds.height}px`;
      indicator.style.setProperty("--glass-x", `${targetBounds.left - tabsBounds.left - tabs.clientLeft}px`);
      indicator.style.setProperty("--glass-y", `${targetBounds.top - tabsBounds.top - tabs.clientTop}px`);
      activeTarget = target;
    };

    options.forEach((option) => {
      option.addEventListener("pointerenter", () => placeIndicator(option));
      option.addEventListener("focus", () => placeIndicator(option));
    });
    tabs.addEventListener("click", (event) => {
      const clickedOption = event.target.closest(".tab");
      if (clickedOption && tabs.contains(clickedOption)) placeIndicator(getActiveOption());
    });
    tabs.addEventListener("pointerleave", () => placeIndicator(getActiveOption()));
    tabs.addEventListener("focusout", (event) => {
      if (!tabs.contains(event.relatedTarget)) placeIndicator(getActiveOption());
    });

    placeIndicator(activeTarget);
    requestAnimationFrame(() => tabs.classList.add("has-glass-indicator"));
    window.addEventListener("resize", () => placeIndicator(activeTarget));
  });
})();
