import { describe, expect, it } from "vitest";
import { prefersHtml, renderLandingPage, renderTunnelOfflinePage } from "../src/pages";

describe("prefersHtml", () => {
  it("is false without an Accept header", () => {
    expect(prefersHtml(undefined)).toBe(false);
    expect(prefersHtml("")).toBe(false);
  });

  it("is true for a browser Accept header", () => {
    expect(
      prefersHtml("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"),
    ).toBe(true);
  });

  it("is false for JSON-first clients", () => {
    expect(prefersHtml("application/json")).toBe(false);
    expect(prefersHtml("application/json, text/html")).toBe(false);
  });

  it("is false for wildcard-only clients (curl)", () => {
    expect(prefersHtml("*/*")).toBe(false);
  });

  it("is case-insensitive", () => {
    expect(prefersHtml("TEXT/HTML")).toBe(true);
  });
});

describe("page rendering", () => {
  it("landing page mentions the platform domain and install command", () => {
    const html = renderLandingPage("wishtunnel.com");
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("wishtunnel.com");
    expect(html).toContain("npm install -g @wishtunnel/cli");
  });

  it("offline page names the dead subdomain", () => {
    const html = renderTunnelOfflinePage("myapp");
    expect(html).toContain("Tunnel offline");
    expect(html).toContain("myapp");
  });

  it("offline page escapes hostile Host header content", () => {
    const html = renderTunnelOfflinePage('<script>alert("x")</script>');
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;");
  });
});
