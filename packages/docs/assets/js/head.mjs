// Runs in <head> before the page renders, so it is a blocking script rather than part of main.mjs.
// It replaces what used to be inline scripts, so the site needs no 'unsafe-inline' in its script-src CSP.

// Apply the saved color theme before first paint, to avoid a flash of the wrong theme
const theme = localStorage.getItem('theme');
if (theme) {
  document.documentElement.setAttribute('data-theme', theme);
}

// Queue Kapa API calls made before the async widget bundle loads
if (!window.Kapa) {
  const kapa = function () {
    kapa.c(arguments);
  };
  kapa.q = [];
  kapa.c = function (args) {
    kapa.q.push(args);
  };
  window.Kapa = kapa;
}
