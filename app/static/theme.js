try {
  var t = localStorage.getItem("theme");
  if (t === "dark" || t === "light") document.documentElement.classList.add(t);
} catch (e) {}
