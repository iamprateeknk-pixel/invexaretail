export class PanelConfigurationError extends Error {}

function httpsOrigin(value, name) {
  const input = typeof value === 'string' ? value.trim() : '';
  if (/^https:\/\/[^\s/?#\\@]+\/?$/i.test(input)) {
    try {
      return new URL(input).origin;
    } catch {
      // Use the same configuration error for an invalid host or port.
    }
  }
  throw new PanelConfigurationError(`${name} must be an explicit HTTPS origin.`);
}

export function panelOrigins(apiBase, webAppUrl) {
  return {
    api: httpsOrigin(apiBase, 'VITE_API_BASE'),
    web: httpsOrigin(webAppUrl, 'VITE_WEB_APP_URL'),
  };
}

export function controlPlaneHtml(apiBase, webAppUrl) {
  const { api, web } = panelOrigins(apiBase, webAppUrl);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="description" content="Invexa Retail Control Plane" />
    <title>Invexa Control Plane</title>
    <style>
      :root {
        color-scheme: light;
        --background: oklch(0.97 0.01 265);
        --foreground: #14243c;
        --card: oklch(1 0 0);
        --muted: oklch(0.5 0.03 265);
        --primary: #20578a;
        --primary-foreground: #fff;
        --ring: #137e77;
        --border: oklch(0.91 0.01 265);
        --control-border: #77869a;
        --error-text: #982923;
        --error-surface: #fff1ef;
        --radius: 0.65rem;
        font-family: Inter, "Segoe UI", sans-serif;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          color-scheme: dark;
          --background: oklch(0.18 0.02 265);
          --foreground: #e9eff7;
          --card: oklch(0.22 0.02 265);
          --muted: oklch(0.73 0.02 265);
          --primary: #8abdf2;
          --primary-foreground: #14243c;
          --ring: #67d9cd;
          --border: oklch(1 0 0 / 12%);
          --control-border: #77869a;
          --error-text: #ffc0bb;
          --error-surface: #442521;
        }
      }
      * { box-sizing: border-box; }
      html, body, #root { min-height: 100%; margin: 0; }
      body { background: var(--background); color: var(--foreground); }
      .login-shell { min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; }
      .card {
        width: 100%; max-width: 420px; background: var(--card); border: 1px solid var(--border);
        border-radius: var(--radius); box-shadow: 0 10px 30px rgb(15 23 42 / 6%); padding: 28px 24px;
      }
      .eyebrow { margin: 0 0 8px; font-size: 11px; font-weight: 700; letter-spacing: 0.18em; text-transform: uppercase; color: var(--muted); }
      h1 { margin: 0 0 8px; font-size: 24px; }
      h2 { margin: 0 0 6px; font-size: 18px; }
      .lede { margin: 0 0 20px; font-size: 14px; line-height: 1.45; color: var(--muted); }
      form { display: grid; gap: 14px; }
      label { display: grid; gap: 6px; font-size: 14px; font-weight: 600; }
      input {
        width: 100%; min-height: 44px; border: 1px solid var(--control-border); border-radius: 8px; padding: 8px 12px;
        font: inherit; background: var(--card); color: var(--foreground);
      }
      :focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
      button {
        min-height: 44px; padding: 8px 14px; border: 0; border-radius: 8px;
        background: var(--primary); color: var(--primary-foreground);
        font: inherit; font-weight: 600; cursor: pointer;
      }
      button:disabled { opacity: 0.6; cursor: not-allowed; }
      button.secondary { background: transparent; color: var(--foreground); border: 1px solid var(--control-border); }
      .error {
        margin: 0; padding: 10px 12px; border-radius: 8px;
        border: 1px solid currentColor;
        background: var(--error-surface); color: var(--error-text); font-size: 14px;
      }
      .panel { min-height: 100vh; padding: 32px 24px; }
      .panel-inner { max-width: 880px; margin: 0 auto; display: grid; gap: 20px; }
      .row { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 12px; align-items: start; }
      .row .lede { margin-bottom: 0; }
      .companies { display: grid; gap: 16px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr)); }
      .company { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 18px; display: grid; gap: 12px; overflow-wrap: anywhere; }
      .company p { margin: 0; color: var(--muted); font-size: 13px; }
      [hidden] { display: none !important; }
    </style>
  </head>
  <body data-invexa="control-plane">
    <div id="root">
      <main class="login-shell" id="login-view">
        <section class="card">
          <p class="eyebrow">Invexa Platform</p>
          <h1 id="login-heading" tabindex="-1">Control Plane</h1>
          <p class="lede">Sign in as a Super Admin to manage a company.</p>
          <form id="login-form">
            <label for="control-email">
              Email
              <input id="control-email" name="email" type="email" autocomplete="username" required />
            </label>
            <label for="control-password">
              Password
              <input id="control-password" name="password" type="password" autocomplete="current-password" required />
            </label>
            <p class="error" id="login-error" role="alert" hidden></p>
            <button type="submit" id="sign-in">Sign in</button>
          </form>
        </section>
      </main>
      <main class="panel" id="company-view" hidden>
        <div class="panel-inner">
          <div class="row">
            <div>
              <p class="eyebrow">Platform Super Admin</p>
              <h1 id="company-heading" tabindex="-1">Select one company</h1>
              <p class="lede">Lock your session to a company to manage its users, Studio and billing.</p>
            </div>
            <button type="button" class="secondary" id="sign-out-companies">Sign out</button>
          </div>
          <p class="error" id="company-error" role="alert" hidden></p>
          <p class="lede" id="company-empty" hidden>No companies are available for this account.</p>
          <div class="companies" id="company-list"></div>
        </div>
      </main>
      <main class="panel" id="locked-view" hidden>
        <div class="panel-inner">
          <div class="row">
            <div>
              <p class="eyebrow">Control Plane</p>
              <h1 id="locked-heading" tabindex="-1">Open the Control Plane</h1>
              <p class="lede" id="handoff-status" role="status">Opening the workspace…</p>
            </div>
            <button type="button" class="secondary" id="sign-out-locked">Sign out</button>
          </div>
          <p class="error" id="handoff-error" role="alert" hidden></p>
          <div><button type="button" id="retry-handoff" hidden>Retry opening workspace</button></div>
        </div>
      </main>
    </div>
    <script>
      const API_BASE = ${JSON.stringify(api)};
      const WEB_APP_URL = ${JSON.stringify(web)};
      const STORAGE_KEY = "invexa_control_session";
      const loginView = document.getElementById("login-view");
      const companyView = document.getElementById("company-view");
      const lockedView = document.getElementById("locked-view");
      const loginForm = document.getElementById("login-form");
      const loginError = document.getElementById("login-error");
      const companyError = document.getElementById("company-error");
      const companyList = document.getElementById("company-list");
      const handoffError = document.getElementById("handoff-error");
      const handoffStatus = document.getElementById("handoff-status");
      const retryHandoff = document.getElementById("retry-handoff");
      const signInButton = document.getElementById("sign-in");
      const emailInput = document.getElementById("control-email");
      const passwordInput = document.getElementById("control-password");

      function readSession() {
        try {
          const raw = localStorage.getItem(STORAGE_KEY);
          return raw ? JSON.parse(raw) : null;
        } catch {
          return null;
        }
      }

      function writeSession(session) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
        return session;
      }

      function clearSession() {
        localStorage.removeItem(STORAGE_KEY);
      }

      function showError(node, message) {
        if (!message) {
          node.hidden = true;
          node.textContent = "";
          return;
        }
        node.hidden = false;
        node.textContent = message;
      }

      async function controlRequest(path, { token, method = "GET", body } = {}) {
        const response = await fetch(API_BASE + path, {
          method,
          cache: "no-store",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: "Bearer " + token } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const payload = await response.json().catch(function () { return {}; });
        if (!response.ok) {
          throw new Error(payload.error || payload.message || ("Request failed (" + response.status + ")"));
        }
        return payload;
      }

      async function openWorkspace(session) {
        const controlToken = session.controlToken;
        showError(handoffError, "");
        retryHandoff.hidden = true;
        handoffStatus.hidden = false;
        try {
          // Only a one-time code goes in the URL.
          const result = await controlRequest("/control/v1/sessions/handoff", { token: controlToken, method: "POST", body: { session: session } });
          if (readSession()?.controlToken !== controlToken) return;
          clearSession();
          window.location.href = WEB_APP_URL + "/#/control?code=" + encodeURIComponent(result.code);
        } catch (error) {
          if (readSession()?.controlToken !== controlToken) return;
          handoffStatus.hidden = true;
          showError(handoffError, error.message || "Could not open the Control Plane");
          retryHandoff.hidden = false;
        }
      }

      function render(session) {
        const platformToken = session && session.platformToken;
        const controlToken = session && session.controlToken;
        if (controlToken) {
          lockedView.hidden = false;
          loginView.hidden = true;
          companyView.hidden = true;
          document.getElementById("locked-heading").focus();
          void openWorkspace(session);
          return;
        }
        loginView.hidden = Boolean(platformToken);
        companyView.hidden = !platformToken;
        lockedView.hidden = true;
        if (platformToken) {
          const companies = (session && session.companies) || [];
          document.getElementById("company-empty").hidden = companies.length > 0;
          companyList.innerHTML = companies.map(function (entry) {
            const disabled = entry.status !== "active" ? "disabled" : "";
            return '<article class="company"><div><h2>' + escapeHtml(entry.name) + '</h2><p>' +
              escapeHtml(entry.id) + ' · ' + escapeHtml(entry.planId) + ' · ' + escapeHtml(entry.status) +
              '</p></div><button type="button" aria-label="Lock session for ' + escapeHtml(entry.name) +
              '" data-company-id="' + escapeHtml(entry.id) + '" ' + disabled +
              '>Lock session</button></article>';
          }).join("");
          document.getElementById("company-heading").focus();
        }
      }

      function escapeHtml(value) {
        return String(value == null ? "" : value)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;");
      }

      loginForm.addEventListener("submit", async function (event) {
        event.preventDefault();
        signInButton.disabled = true;
        signInButton.textContent = "Signing in…";
        showError(loginError, "");
        try {
          const login = await controlRequest("/control/v1/auth/login", {
            method: "POST",
            body: { email: emailInput.value.trim().toLowerCase(), password: passwordInput.value },
          });
          writeSession({
            platformToken: login.token,
            user: login.user,
            companies: login.companies || [],
          });
          passwordInput.value = "";
          render(readSession());
        } catch (caught) {
          showError(loginError, caught instanceof Error ? caught.message : "Login failed");
        } finally {
          signInButton.disabled = false;
          signInButton.textContent = "Sign in";
        }
      });

      companyList.addEventListener("click", async function (event) {
        const button = event.target.closest("button[data-company-id]");
        if (!button) return;
        const session = readSession();
        showError(companyError, "");
        button.disabled = true;
        try {
          const selected = await controlRequest("/control/v1/sessions/select-company", {
            token: session.platformToken,
            method: "POST",
            body: { companyId: button.getAttribute("data-company-id") },
          });
          const current = readSession();
          if (current?.platformToken !== session.platformToken || current.controlToken) return;
          writeSession({
            ...session,
            controlToken: selected.token,
            company: selected.company,
            controlSession: selected.session,
          });
          render(readSession());
        } catch (caught) {
          if (readSession()?.platformToken !== session.platformToken || companyView.hidden) return;
          showError(companyError, caught instanceof Error ? caught.message : "Company lock failed");
          button.disabled = false;
        }
      });

      function signOut() {
        clearSession();
        showError(loginError, "");
        showError(companyError, "");
        render(null);
        document.getElementById("login-heading").focus();
      }

      document.getElementById("sign-out-companies").addEventListener("click", signOut);
      document.getElementById("sign-out-locked").addEventListener("click", signOut);
      retryHandoff.addEventListener("click", function () {
        const session = readSession();
        if (session?.controlToken) {
          document.getElementById("locked-heading").focus();
          void openWorkspace(session);
        }
      });

      // Linked sign-in from the Windows app (#link=<one-time code>). The code is removed from the
      // address bar before anything else, then traded once for a platform session.
      async function redeemLinkCode() {
        const match = /^#link=([A-Za-z0-9_-]{20,200})$/.exec(window.location.hash || "");
        if (!match) return;
        history.replaceState(null, "", window.location.pathname + window.location.search);
        try {
          const result = await controlRequest("/control/v1/auth/app-link/exchange", { method: "POST", body: { code: match[1] } });
          if (result && result.session && result.session.platformToken) writeSession(result.session);
        } catch (caught) {
          showError(loginError, "The linked sign-in has expired. Reload, or sign in with your platform account.");
        }
      }

      redeemLinkCode().finally(function () { render(readSession()); });
    </script>
  </body>
</html>`;
}
