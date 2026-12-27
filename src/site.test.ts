/**
 * Static checks for the GitHub Pages docs in site/.
 * Pages ship a strict CSP, so every HTML file must stay free of inline
 * styles, external origins, and unlabeled SVG diagrams.
 */

import { describe, it, expect } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SITE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "site");

function siteHtmlFiles(): string[] {
  return readdirSync(SITE_DIR)
    .filter((name) => name.endsWith(".html"))
    .sort();
}

function readSiteHtml(name: string): string {
  return readFileSync(join(SITE_DIR, name), "utf-8");
}

function cspContent(html: string): string | null {
  const match = html.match(
    /<meta\s+http-equiv=["']Content-Security-Policy["']\s+content=["']([^"']+)["']/i
  );
  return match?.[1] ?? null;
}

function relativeHtmlHrefs(html: string): string[] {
  const hrefs: string[] = [];
  const pattern = /\bhref=["']([^"']+)["']/gi;
  for (const match of html.matchAll(pattern)) {
    const href = match[1];
    if (!href) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
    if (href.startsWith("#") || href.startsWith("mailto:")) continue;
    const path = href.split("#")[0] ?? "";
    if (path.endsWith(".html")) hrefs.push(path);
  }
  return hrefs;
}

function inlineSvgTags(html: string): string[] {
  return [...html.matchAll(/<svg\b[^>]*>/gi)].map((match) => match[0]);
}

describe("site HTML", () => {
  const pages = siteHtmlFiles();

  it("includes the documentation pages", () => {
    expect(pages).toEqual(
      expect.arrayContaining(["index.html", "cli.html", "config.html", "operations.html", "agents.html"])
    );
  });

  it.each(pages)("%s keeps a strict CSP with no unsafe-inline or external origins", (page) => {
    const html = readSiteHtml(page);
    const csp = cspContent(html);
    expect(csp, `${page} is missing a Content-Security-Policy meta tag`).toBeTruthy();
    expect(csp).not.toMatch(/unsafe-inline/i);
    expect(csp).not.toMatch(/https?:/i);
    expect(csp).not.toMatch(/\*/);
  });

  it.each(pages)("%s has no inline style attributes", (page) => {
    const html = readSiteHtml(page);
    expect(html).not.toMatch(/\sstyle\s*=/i);
  });

  it.each(pages)("%s relative .html links resolve inside site/", (page) => {
    const html = readSiteHtml(page);
    for (const href of relativeHtmlHrefs(html)) {
      expect(existsSync(join(SITE_DIR, href)), `${page} links to missing ${href}`).toBe(true);
    }
  });

  it.each(pages)("%s inline SVG diagrams are accessible", (page) => {
    const html = readSiteHtml(page);
    for (const tag of inlineSvgTags(html)) {
      expect(tag, `${page} SVG is missing role="img"`).toMatch(/\brole=["']img["']/i);
      expect(
        /\baria-labelledby=["'][^"']+["']/i.test(tag) || /\baria-label=["'][^"']+["']/i.test(tag),
        `${page} SVG needs aria-labelledby or aria-label`
      ).toBe(true);
    }
  });
});
