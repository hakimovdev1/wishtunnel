/**
 * Specification for the branded HTML pages.
 *
 * These pages are the only place the server emits HTML, and one of them
 * interpolates a value derived from the attacker-controlled Host header.
 * Contract: nothing interpolated can escape its element, the pages are fully
 * self-contained, and API clients never receive HTML by accident.
 */
import { describe, expect, it } from "vitest";
import { prefersHtml, renderLandingPage, renderTunnelOfflinePage } from "../../src/pages";

const XSS_PAYLOADS = [
  "<script>alert(1)</script>",
  "</code><script>alert(1)</script>",
  '"><img src=x onerror=alert(1)>',
  "'><svg/onload=alert(1)>",
  "<img src=x onerror=alert(1)>",
  "javascript:alert(1)",
  "</title><script>alert(1)</script>",
  "<iframe src=javascript:alert(1)>",
  "&lt;script&gt;",
  "<script>alert(1)</script>",
  "<a href='x'>",
  "</style><script>alert(1)</script>",
];

describe("landing page", () => {
  const html = renderLandingPage("wishtunnel.com");

  it("is a complete HTML document", () => {
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("</html>");
  });

  it("declares its character set", () => {
    expect(html).toContain('<meta charset="utf-8">');
  });

  it("is responsive", () => {
    expect(html).toContain("viewport");
  });

  it("names the platform", () => {
    expect(html).toContain("wishtunnel");
  });

  it("shows the configured domain so users know where tunnels appear", () => {
    expect(html).toContain("wishtunnel.com");
  });

  it("tells a visitor how to install the CLI", () => {
    expect(html).toContain("@wishtunnel/cli");
  });

  // A page that loads anything remote leaks visitor IPs to third parties and
  // breaks behind restrictive networks.
  it("loads no external resources", () => {
    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/<img\b/i);
    expect(html).not.toMatch(/https?:\/\/(?!github\.com)/i);
  });

  // Matches an inline handler only inside a real (unescaped) tag — the
  // literal words "on...=" are allowed to appear as escaped, inert text.
  it("carries no inline event handlers", () => {
    expect(html).not.toMatch(/<[^>]*\son[a-z]+\s*=/i);
  });

  it("escapes a hostile domain value", () => {
    const hostile = renderLandingPage("</code><script>alert(1)</script>");
    expect(hostile).not.toContain("<script>alert(1)</script>");
  });

  it("renders the same page for the same domain", () => {
    expect(renderLandingPage("a.test")).toBe(renderLandingPage("a.test"));
  });
});

describe("tunnel offline page", () => {
  const html = renderTunnelOfflinePage("swift-otter-3fa1");

  it("is a complete HTML document", () => {
    expect(html.startsWith("<!doctype html>")).toBe(true);
  });

  it("names the tunnel that is missing", () => {
    expect(html).toContain("swift-otter-3fa1");
  });

  it("explains that the tunnel is offline rather than gone", () => {
    expect(html.toLowerCase()).toContain("offline");
  });

  it("tells the owner how to bring it back", () => {
    expect(html).toContain("wishtunnel http");
  });

  it.each(XSS_PAYLOADS)("neutralizes the payload %j", (payload) => {
    const rendered = renderTunnelOfflinePage(payload);
    expect(rendered).not.toContain("<script");
    expect(rendered).not.toContain("<img");
    expect(rendered).not.toContain("<svg");
    expect(rendered).not.toContain("<iframe");
    // Matches an inline handler only inside a real (unescaped) tag — the
    // literal words "on...=" are allowed to appear as escaped, inert text.
    expect(rendered).not.toMatch(/<[^>]*\son[a-z]+\s*=/i);
  });

  it("escapes ampersands so entities cannot be smuggled in", () => {
    expect(renderTunnelOfflinePage("a&lt;b")).toContain("a&amp;lt;b");
  });

  it("escapes angle brackets", () => {
    const rendered = renderTunnelOfflinePage("<b>");
    expect(rendered).toContain("&lt;b&gt;");
  });

  it("escapes double quotes so an attribute cannot be broken out of", () => {
    expect(renderTunnelOfflinePage('a"b')).toContain("a&quot;b");
  });

  it("escapes single quotes so a single-quoted attribute is safe too", () => {
    const rendered = renderTunnelOfflinePage("a'b");
    expect(rendered).not.toContain("a'b");
  });

  it("does not double-escape ordinary text", () => {
    expect(renderTunnelOfflinePage("plain-name")).toContain("plain-name");
  });

  it("handles an empty subdomain without producing broken markup", () => {
    expect(() => renderTunnelOfflinePage("")).not.toThrow();
  });

  it("handles a very long subdomain", () => {
    expect(() => renderTunnelOfflinePage("x".repeat(1000))).not.toThrow();
  });

  it("loads no external resources", () => {
    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toMatch(/<link\b/i);
  });
});

describe("prefersHtml", () => {
  it.each([
    ["a Chrome Accept header", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"],
    ["a Firefox Accept header", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"],
    ["a bare text/html", "text/html"],
    ["uppercase TEXT/HTML", "TEXT/HTML"],
    ["html before json", "text/html,application/json"],
  ])("serves HTML for %s", (_label, accept) => {
    expect(prefersHtml(accept)).toBe(true);
  });

  it.each([
    ["a missing header", undefined],
    ["an empty header", ""],
    ["curl's default", "*/*"],
    ["an API client", "application/json"],
    ["json before html", "application/json,text/html"],
    ["plain text", "text/plain"],
    ["an octet stream", "application/octet-stream"],
    ["xml only", "application/xml"],
  ])("serves JSON for %s", (_label, accept) => {
    expect(prefersHtml(accept)).toBe(false);
  });

  it("never throws on a malformed Accept header", () => {
    for (const accept of [";;;", "q=", "text/html;q=", "\0", ",,,,"]) {
      expect(() => prefersHtml(accept)).not.toThrow();
    }
  });
});
