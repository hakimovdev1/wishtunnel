/**
 * Minimal branded HTML pages served to browsers hitting the apex domain or a
 * dead tunnel. API clients keep receiving JSON; only requests that explicitly
 * prefer text/html get these.
 */

const PAGE_STYLE = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    min-height: 100vh; display: flex; align-items: center; justify-content: center;
    background: #0f1117; color: #e6e8ee; padding: 24px;
  }
  main { max-width: 460px; width: 100%; text-align: center; }
  .badge {
    display: inline-block; font-size: 13px; letter-spacing: 0.08em;
    text-transform: uppercase; color: #a78bfa; margin-bottom: 16px;
  }
  h1 { font-size: 28px; font-weight: 700; margin-bottom: 12px; }
  p { color: #9aa0ae; line-height: 1.6; }
  code {
    font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 14px;
    background: #1b1e28; border: 1px solid #2a2e3c; border-radius: 6px;
    padding: 2px 8px; color: #c4b5fd;
  }
  .card {
    background: #151823; border: 1px solid #232736; border-radius: 14px;
    padding: 40px 32px;
  }
  .footer { margin-top: 20px; font-size: 13px; color: #6b7180; }
  a { color: #a78bfa; text-decoration: none; }
`;

/** The Host header is attacker-controlled; escape anything derived from it. */
function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<main>
<div class="card">
<span class="badge">wishtunnel</span>
${body}
</div>
<div class="footer">powered by <a href="https://github.com/hakimovdev1/wishtunnel">wishtunnel</a></div>
</main>
</body>
</html>`;
}

/** Landing page for the apex domain. */
export function renderLandingPage(domain: string): string {
  const safe = escapeHtml(domain);
  return page(
    "wishtunnel — secure tunnels to localhost",
    `<h1>Secure tunnels to localhost</h1>
<p>Expose a local server to the internet in one command:</p>
<p style="margin-top:16px"><code>npm install -g @wishtunnel/cli</code></p>
<p style="margin-top:8px"><code>wishtunnel http 3000</code></p>
<p style="margin-top:16px">Your app becomes reachable at <code>&lt;name&gt;.${safe}</code>.</p>`,
  );
}

/** 404 page for a subdomain with no live tunnel behind it. */
export function renderTunnelOfflinePage(subdomain: string): string {
  const safe = escapeHtml(subdomain);
  return page(
    "Tunnel not found — wishtunnel",
    `<h1>Tunnel offline</h1>
<p><code>${safe}</code> is not connected right now.</p>
<p style="margin-top:12px">If this is your tunnel, start it again with
<code>wishtunnel http &lt;port&gt; ${safe}</code>.</p>`,
  );
}

/** True when the client is a browser that prefers an HTML answer. */
export function prefersHtml(acceptHeader: string | undefined): boolean {
  if (!acceptHeader) return false;
  const accept = acceptHeader.toLowerCase();
  const htmlIndex = accept.indexOf("text/html");
  if (htmlIndex === -1) return false;
  const jsonIndex = accept.indexOf("application/json");
  return jsonIndex === -1 || htmlIndex < jsonIndex;
}
