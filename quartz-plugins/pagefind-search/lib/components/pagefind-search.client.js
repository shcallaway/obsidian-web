// Opens Pagefind's Component UI (<pagefind-modal>) from the search button and Cmd/Ctrl+K.
// Nothing from static/pagefind/ is fetched until the button is focused or clicked, or
// Cmd/Ctrl+K is pressed: the vault has about 2,600 notes and the index stays on the server
// until someone searches.
//
// Quartz runs this once per full page load and fires `nav` after every SPA navigation, so
// all DOM work happens in the `nav` handler and every listener is removed through
// window.addCleanup.

const BUNDLE_FILE = "pagefind-component-ui";

// Shared across navigations: the stylesheet link and the module import happen once.
const shared = (window.__vaultSearch ??= { loading: null });

const bundleBase = () =>
  new URL(
    "pagefind/",
    window.quartzStaticUrl ?? new URL("/static/", location.origin),
  ).href;

// Resolves once the Component UI's custom elements are defined; a failed load is retried
// on the next open.
function loadUi() {
  if (shared.loading) return shared.loading;
  const base = bundleBase();
  if (!document.querySelector("link[data-pagefind-ui]")) {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = `${base}${BUNDLE_FILE}.css`;
    link.dataset.pagefindUi = "";
    document.head.append(link);
  }
  shared.loading = import(`${base}${BUNDLE_FILE}.js`)
    .then(() => {
      // The UI finds its bundle from the URL of its own <script>, which a dynamic import
      // does not have, so point it at the files next to it. Result links are the page paths
      // Pagefind indexed (`postmortems/x.html`), relative to the site root, which is two
      // levels above static/pagefind/ (otherwise they would hang off the bundle's parent).
      window.PagefindComponents.configureInstance("default", {
        bundlePath: base,
        baseUrl: new URL("../../", base).pathname,
      });
    })
    .catch((error) => {
      shared.loading = null;
      throw error;
    });
  return shared.loading;
}

// Pagefind reports Quartz's `foo/bar.html` files under that name; the site's links and the
// address bar have no extension, so results are rewritten before the router reads them.
function cleanResultLink(event) {
  const link =
    event.target instanceof Element ? event.target.closest("a[href]") : null;
  const href = link?.getAttribute("href");
  if (href?.endsWith(".html"))
    link.setAttribute("href", href.slice(0, -".html".length));
}

document.addEventListener("nav", () => {
  const root = document.querySelector(".search");
  const button = root?.querySelector(".search-button");
  if (!root || !button) return;

  const hint = button.querySelector(".search-shortcut");
  if (hint && window.matchMedia("(hover: hover)").matches) {
    hint.textContent = /Mac|iPhone|iPad/.test(navigator.platform)
      ? "⌘K"
      : "Ctrl K";
    hint.hidden = false;
  }

  const setExpanded = (value) =>
    button.setAttribute("aria-expanded", String(value));

  async function open() {
    try {
      await loadUi();
    } catch (error) {
      console.error("[search] could not load static/pagefind/", error);
      return;
    }
    let modal = root.querySelector("pagefind-modal");
    if (!modal) {
      modal = document.createElement("pagefind-modal");
      modal.addEventListener("pointerover", cleanResultLink, true);
      modal.addEventListener("focusin", cleanResultLink, true);
      modal.addEventListener("click", cleanResultLink, true);
      root.append(modal);
      // `close` does not bubble; the capture phase still sees the inner dialog's event.
      modal.addEventListener("close", () => setExpanded(false), true);
    }
    setExpanded(true);
    modal.open();
  }

  const onKeydown = (event) => {
    if (
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      event.key.toLowerCase() === "k"
    ) {
      event.preventDefault();
      void open();
    }
  };

  button.addEventListener("click", open);
  const warm = () => void loadUi().catch(() => {});
  button.addEventListener("focus", warm, { once: true });
  document.addEventListener("keydown", onKeydown);
  // A result click navigates: close the dialog so its scroll lock does not outlive the page.
  const closeModal = () => root.querySelector("pagefind-modal")?.close();
  document.addEventListener("prenav", closeModal);

  window.addCleanup(() => {
    button.removeEventListener("click", open);
    button.removeEventListener("focus", warm);
    document.removeEventListener("keydown", onKeydown);
    document.removeEventListener("prenav", closeModal);
  });
});
