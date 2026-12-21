try {
  const t = localStorage.getItem("theme");
  if (t === "dark" || t === "light") document.documentElement.classList.add(t);
} catch (e) {
  // storage blocked: follow the system theme
}
