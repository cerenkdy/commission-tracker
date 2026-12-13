// Artist page: sign in with Microsoft Entra ID, manage commissions, upload artwork.

import { PublicClientApplication } from "@azure/msal-browser";
import { STATUS_LABELS, el, commissionCard, showMessage } from "./render.js";

const SCOPES = ["openid", "profile"];

let msal = null;
let account = null;
let allItems = [];
let pollTimer = null;

const $ = (id) => document.getElementById(id);

// Google Analytics 4

function startAnalytics(gaId) {
  window.dataLayer = window.dataLayer || [];
  window.gtag = function gtag() {
    window.dataLayer.push(arguments);
  };
  if (!gaId) return; // gtag() calls become harmless no-ops
  const script = document.createElement("script");
  script.async = true;
  script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(gaId)}`;
  document.head.append(script);
  window.gtag("js", new Date());
  window.gtag("config", gaId);
}

// Sign-in
async function getToken() {
  try {
    const result = await msal.acquireTokenSilent({ scopes: SCOPES, account });
    return result.idToken;
  } catch (err) {
    // Session expired: send the user through sign-in again.
    await msal.loginRedirect({ scopes: SCOPES });
    throw err;
  }
}

async function api(path, options = {}) {
  const token = await getToken();
  const response = await fetch(path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(options.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

// List
function renderFilter() {
  const select = $("client-filter");
  const current = select.value;
  const clients = [...new Set(allItems.map((i) => i.clientName))].sort((a, b) => a.localeCompare(b));
  select.replaceChildren(
    el("option", { value: "", text: "All clients" }),
    ...clients.map((name) => el("option", { value: name, text: name }))
  );
  select.value = clients.includes(current) ? current : "";
  $("client-link").hidden = !select.value;
}

function renderList() {
  const filter = $("client-filter").value;
  const items = filter ? allItems.filter((i) => i.clientName === filter) : allItems;

  const cards = items.map((item) => {
    const statusPicker = el(
      "select",
      {
        "aria-label": "Status",
        onchange: async (event) => {
          try {
            await api(`/api/commissions/${item.id}`, {
              method: "PATCH",
              body: JSON.stringify({ status: event.target.value }),
            });
            await loadList();
          } catch (err) {
            showMessage(err.message, "error");
          }
        },
      },
      Object.entries(STATUS_LABELS).map(([value, label]) =>
        el("option", { value, text: label, selected: value === item.status })
      )
    );
    const remove = el("button", {
      class: "button ghost danger",
      text: "Delete",
      onclick: async () => {
        if (!window.confirm(`Delete "${item.title}"? This also deletes its file.`)) return;
        try {
          await api(`/api/commissions/${item.id}`, { method: "DELETE" });
          await loadList();
        } catch (err) {
          showMessage(err.message, "error");
        }
      },
    });
    return commissionCard(item, [statusPicker, remove]);
  });

  $("list").replaceChildren(...cards);
  $("empty").hidden = allItems.length > 0;
}

async function loadList() {
  const data = await api("/api/commissions");
  allItems = data.commissions;
  renderFilter();
  renderList();

  // While a file is still being processed by the Lambda function, check again.
  clearTimeout(pollTimer);
  if (allItems.some((i) => i.fileStatus === "pending")) {
    pollTimer = setTimeout(() => loadList().catch(() => {}), 3000);
  }
}

// New commission + upload
async function onSubmit(event) {
  event.preventDefault();
  const form = event.target;
  const file = form.file.files[0];
  const status = $("form-status");
  $("save").disabled = true;
  showMessage("");

  try {
    status.textContent = "Saving…";
    const created = await api("/api/commissions", {
      method: "POST",
      body: JSON.stringify({
        clientName: form.clientName.value,
        title: form.title.value,
        submissionDate: form.submissionDate.value,
        status: form.status.value,
        notes: form.notes.value,
        fileName: file ? file.name : "",
        fileType: file ? file.type || "application/octet-stream" : "",
      }),
    });

    if (file && created.uploadUrl) {
      status.textContent = "Uploading artwork…";
      // The file goes straight from the browser to the private S3 bucket.
      const upload = await fetch(created.uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": file.type || "application/octet-stream" },
        body: file,
      });
      if (!upload.ok) throw new Error(`Upload failed (${upload.status})`);

      // GA4 custom event
      window.gtag("event", "upload_artwork", {
        file_type: file.type || "unknown",
        file_size_kb: Math.round(file.size / 1024),
      });
    }

    form.reset();
    form.submissionDate.value = new Date().toISOString().slice(0, 10);
    status.textContent = "Saved.";
    setTimeout(() => (status.textContent = ""), 2500);
    await loadList();
  } catch (err) {
    status.textContent = "";
    showMessage(err.message, "error");
  } finally {
    $("save").disabled = false;
  }
}

// Client portal link
async function onClientLink() {
  const clientName = $("client-filter").value;
  if (!clientName) return;
  try {
    const { token } = await api("/api/portal-links", {
      method: "POST",
      body: JSON.stringify({ clientName }),
    });
    const url = `${window.location.origin}/portal.html?token=${token}`;
    let copied = false;
    try {
      await navigator.clipboard.writeText(url);
      copied = true;
    } catch (err) {
      copied = false;
    }
    const box = $("link-result");
    box.replaceChildren(
      document.createTextNode(copied ? "Link copied: " : "Client link: "),
      el("a", { href: url, target: "_blank", rel: "noopener", text: url })
    );
    box.hidden = false;
    window.gtag("event", "share_client_link");
  } catch (err) {
    showMessage(err.message, "error");
  }
}

// Start
async function start() {
  const config = await fetch("/api/config").then((r) => r.json());
  startAnalytics(config.gaId);

  if (!config.tenantId || !config.clientId) {
    showMessage("Sign-in is not configured yet (missing Entra tenant ID or client ID).", "error");
    return;
  }

  msal = new PublicClientApplication({
    auth: {
      clientId: config.clientId,
      authority: `https://login.microsoftonline.com/${config.tenantId}`,
      redirectUri: window.location.origin,
    },
    cache: { cacheLocation: "sessionStorage" },
  });
  await msal.initialize();

  // Finishes the sign-in when Microsoft sends the user back to this page.
  const result = await msal.handleRedirectPromise();
  account = (result && result.account) || msal.getAllAccounts()[0] || null;

  $("sign-in").addEventListener("click", () => msal.loginRedirect({ scopes: SCOPES }));
  $("sign-out").addEventListener("click", () => msal.logoutRedirect({ account }));

  if (!account) {
    $("signed-out").hidden = false;
    return;
  }

  if (result) window.gtag("event", "login", { method: "Microsoft Entra ID" });

  $("user-name").textContent = account.name || account.username || "";
  $("sign-out").hidden = false;
  $("signed-in").hidden = false;
  $("new-form").submissionDate.value = new Date().toISOString().slice(0, 10);
  $("new-form").addEventListener("submit", onSubmit);
  $("client-filter").addEventListener("change", () => {
    $("client-link").hidden = !$("client-filter").value;
    $("link-result").hidden = true;
    renderList();
  });
  $("client-link").addEventListener("click", onClientLink);

  await loadList();
}

start().catch((err) => {
  console.error(err);
  showMessage(`Could not start the app: ${err.message}`, "error");
});
