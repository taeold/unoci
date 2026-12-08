(function () {
  var t = localStorage.getItem("lo0-theme") || "dark";
  document.documentElement.dataset.theme = t;
  document.documentElement.style.colorScheme = t;
})();
