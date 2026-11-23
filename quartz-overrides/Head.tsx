// Replaces quartz/components/Head.tsx at the pinned Quartz commit (see Dockerfile).
// Differences from upstream: no Google Fonts, no cdnjs preconnect, no Open Graph or
// Twitter tags, and a noindex robots tag. Every other request is to this host, so no
// note path is sent to a third party. Re-diff against upstream when bumping Quartz.
import { i18n } from "../i18n";
import { unescapeHTML } from "../util/escape";
import { FullSlug, joinSegments, pathToRoot } from "../util/path";
import {
  CSSResourceToStyleElement,
  JSResourceToScriptElement,
} from "../util/resources";
import {
  QuartzComponent,
  QuartzComponentConstructor,
  QuartzComponentProps,
} from "./types";

export default (() => {
  const Head: QuartzComponent = ({
    cfg,
    fileData,
    externalResources,
  }: QuartzComponentProps) => {
    const titleSuffix = cfg.pageTitleSuffix ?? "";
    const title =
      (fileData.frontmatter?.title ?? i18n(cfg.locale).propertyDefaults.title) +
      titleSuffix;
    const description =
      fileData.frontmatter?.socialDescription ??
      fileData.frontmatter?.description ??
      unescapeHTML(
        fileData.description?.trim() ??
          i18n(cfg.locale).propertyDefaults.description,
      );

    const { css, js, additionalHead } = externalResources;

    const url = new URL(`https://${cfg.baseUrl ?? "example.com"}`);
    const path = url.pathname as FullSlug;
    const baseDir = fileData.slug === "404" ? path : pathToRoot(fileData.slug!);
    const iconPath = joinSegments(baseDir, "static/icon.png");

    const coreStylesheet = css[0]?.content;
    const coreScript = js.find(
      (r) => r.loadTime === "beforeDOMReady" && r.contentType === "external",
    );

    return (
      <head>
        <title>{title}</title>
        <meta charSet="utf-8" />
        {coreStylesheet && (
          <link rel="preload" href={coreStylesheet} as="style" />
        )}
        {coreScript && coreScript.contentType === "external" && (
          <link rel="preload" href={coreScript.src} as="script" />
        )}
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <meta name="robots" content="noindex, nofollow" />
        <meta name="referrer" content="no-referrer" />
        <link rel="icon" href={iconPath} />
        <meta name="description" content={description} />
        <meta name="generator" content="Quartz" />

        {css.map((resource) => CSSResourceToStyleElement(resource, true))}
        {js
          .filter((resource) => resource.loadTime === "beforeDOMReady")
          .map((res) => JSResourceToScriptElement(res, true))}
        {additionalHead.map((resource) => {
          if (typeof resource === "function") {
            return resource(fileData);
          } else {
            return resource;
          }
        })}
      </head>
    );
  };

  return Head;
}) satisfies QuartzComponentConstructor;
