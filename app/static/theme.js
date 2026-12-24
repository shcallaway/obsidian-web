try {
  const t = localStorage.getItem("theme");
  if (t === "dark" || t === "light") document.documentElement.classList.add(t);
} catch {
  // storage blocked: follow the system theme
}
