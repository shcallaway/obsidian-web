// Search button for the vault. The modal, input and results are Pagefind's own Component UI
// (static/pagefind/pagefind-component-ui.js), which pagefind-search.client.js loads on the
// first open, so a page view costs the button and a few hundred bytes of script. The index
// itself is built by the build loop (`pagefind` over the Quartz output), not by this plugin.
//
// Plain ES modules with no build step: a local plugin is symlinked into place and its
// lib/ is imported as is (Quartz skips the install and build cycle for a local plugin).
import { readFileSync } from "node:fs";
import { h } from "preact";

const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");

const clientScript = read("./pagefind-search.client.js");
const css = read("./pagefind-search.css");

const classNames = (...classes) => classes.filter(Boolean).join(" ");

export const PagefindSearch = () => {
  const PagefindSearch = ({ displayClass }) =>
    h(
      "div",
      { class: classNames(displayClass, "search") },
      h(
        "button",
        {
          type: "button",
          class: "search-button",
          "aria-label": "Search",
          "aria-haspopup": "dialog",
          "aria-expanded": "false",
        },
        h(
          "svg",
          {
            "aria-hidden": "true",
            xmlns: "http://www.w3.org/2000/svg",
            viewBox: "0 0 19.9 19.7",
          },
          h(
            "g",
            { class: "search-path", fill: "none" },
            h("path", { "stroke-linecap": "square", d: "M18.5 18.3l-5.4-5.4" }),
            h("circle", { cx: "8", cy: "8", r: "7" }),
          ),
        ),
        h("p", null, "Search"),
        // Filled in by the client script with the platform's modifier key.
        h("kbd", { class: "search-shortcut", hidden: true }),
      ),
    );

  PagefindSearch.afterDOMLoaded = clientScript;
  PagefindSearch.css = css;
  return PagefindSearch;
};
