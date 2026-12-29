(function initTheme() {
  var theme = "dark";
  try {
    var saved = localStorage.getItem("ideaforge:theme");
    if (saved === "light" || saved === "dark") theme = saved;
  } catch (_) {
    // Storage unavailable; stay on default dark theme.
  }
  document.documentElement.dataset.theme = theme;
})();
