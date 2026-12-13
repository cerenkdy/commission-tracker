// Artist page: sign in with Microsoft Entra ID, manage commissions, upload artwork.

import { PublicClientApplication } from "@azure/msal-browser";
import { STATUS_LABELS, KIND_LABELS, el, commissionCard, showMessage } from "./render.js";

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

// Runs an action and shows its error, if any, at the top of the page.
async function run(action) {
  try {
    showMessage("");
    $("link-result").hidden = true; // an old client link should not stay on screen
    await action();
  } catch (err) {
    showMessage(err.message, "error");
  }
}

// Uploads
// The file goes straight from the browser to the private S3 bucket.
async function uploadToStorage(file, uploadUrl, kind) {
  const upload = await fetch(uploadUrl, {
    method: "PUT",
    headers: { "Content-Type": file.type || "application/octet-stream" },
    body: file,
  });
  if (!upload.ok) throw new Error(`Upload failed (${upload.status})`);

  // GA4 custom event
  window.gtag("event", "upload_artwork", {
    file_kind: kind,
    file_type: file.type || "unknown",
    file_size_kb: Math.round(file.size / 1024),
  });
}

// Opens the file picker and adds the chosen files to an existing commission.
function addFiles(item, kind) {
  const picker = el("input", { type: "file", multiple: true });
  picker.addEventListener("change", () =>
    run(async () => {
      for (const file of picker.files) {
        showMessage(`Uploading ${file.name}…`);
        const created = await api(`/api/commissions/${item.id}/files`, {
          method: "POST",
          body: JSON.stringify({
            fileName: file.name,
            fileType: file.type || "application/octet-stream",
            fileKind: kind,
          }),
        });
        await uploadToStorage(file, created.uploadUrl, kind);
      }
      showMessage("");
      await loadList();
    })
  );
  picker.click();
}

// Client link
async function showClientLink(clientName) {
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
    document.createTextNode(copied ? `Link for ${clientName} copied: ` : `Link for ${clientName}: `),
    el("a", { href: url, target: "_blank", rel: "noopener", text: url })
  );
  box.hidden = false;
  box.scrollIntoView({ block: "nearest" });
  window.gtag("event", "share_client_link");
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

function cardActions(item) {
  const save = (changes) =>
    run(async () => {
      await api(`/api/commissions/${item.id}`, { method: "PATCH", body: JSON.stringify(changes) });
      await loadList();
    });
  const localToday = () => {
    const now = new Date();
    return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  };

  // One status at a time. Choosing "Delivered" also saves today's date as the delivery date.
  const statusPicker = el(
    "select",
    {
      "aria-label": "Status",
      onchange: (event) => {
        const status = event.target.value;
        save(status === "delivered" ? { status, deliveredDate: localToday() } : { status });
      },
    },
    Object.entries(STATUS_LABELS).map(([value, label]) =>
      el("option", { value, text: label, selected: value === item.status })
    )
  );

  // Payment is separate from the status.
  const paidBox = el("label", { class: "check" }, [
    el("input", {
      type: "checkbox",
      checked: item.paid,
      onchange: (event) => save({ paid: event.target.checked }),
    }),
    document.createTextNode("Paid"),
  ]);

  // The delivery date can be corrected while the status is "Delivered".
  const deliveredDate =
    item.status === "delivered"
      ? el("label", { class: "inline" }, [
          document.createTextNode("Delivered on"),
          el("input", {
            type: "date",
            value: item.deliveredDate || "",
            onchange: (event) => event.target.value && save({ deliveredDate: event.target.value }),
          }),
        ])
      : null;

  const addButtons = Object.entries(KIND_LABELS).map(([kind, label]) =>
    el("button", {
      class: "button ghost",
      type: "button",
      text: `+ ${label} file`,
      onclick: () => addFiles(item, kind),
    })
  );

  const link = el("button", {
    class: "button ghost",
    type: "button",
    text: "Client link",
    onclick: () => run(() => showClientLink(item.clientName)),
  });

  const remove = el("button", {
    class: "button ghost danger",
    type: "button",
    text: "Delete",
    onclick: () =>
      run(async () => {
        if (!window.confirm(`Delete "${item.title}"? This also deletes its files.`)) return;
        await api(`/api/commissions/${item.id}`, { method: "DELETE" });
        await loadList();
      }),
  });

  return [
    el("div", { class: "item-state" }, [statusPicker, paidBox, deliveredDate]),
    el("div", { class: "item-actions" }, [...addButtons, link, remove]),
  ];
}

function renderList() {
  const filter = $("client-filter").value;
  const items = filter ? allItems.filter((i) => i.clientName === filter) : allItems;

  const cards = items.map((item) =>
    commissionCard(item, {
      actions: cardActions(item),
      onRemoveFile: (file) =>
        run(async () => {
          if (!window.confirm(`Remove "${file.name}"?`)) return;
          await api(`/api/commissions/${item.id}/files/${file.id}`, { method: "DELETE" });
          await loadList();
        }),
    })
  );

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
  if (allItems.some((i) => i.files.some((f) => f.status === "pending"))) {
    pollTimer = setTimeout(() => loadList().catch(() => {}), 3000);
  }
}

// New commission
async function onSubmit(event) {
  event.preventDefault();
  const form = event.target;
  const file = form.file.files[0];
  const kind = form.fileKind.value;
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
        paid: form.paid.checked,
        deliveredDate: new Date().toISOString().slice(0, 10),
        notes: form.notes.value,
        fileName: file ? file.name : "",
        fileType: file ? file.type || "application/octet-stream" : "",
        fileKind: kind,
      }),
    });

    if (file && created.uploadUrl) {
      status.textContent = "Uploading file…";
      await uploadToStorage(file, created.uploadUrl, kind);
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
  $("client-link").addEventListener("click", () => run(() => showClientLink($("client-filter").value)));

  await loadList();
}

start().catch((err) => {
  console.error(err);
  showMessage(`Could not start the app: ${err.message}`, "error");
});
