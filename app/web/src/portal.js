// Client portal: read-only list of one client's commissions.
// No login; the long random token in the link is the key.

import { commissionCard, showMessage } from "./render.js";

async function start() {
  const token = new URLSearchParams(window.location.search).get("token") || "";
  if (!token) {
    showMessage("This link is incomplete. Please ask the artist for a new one.", "error");
    return;
  }

  const response = await fetch(`/api/portal/${encodeURIComponent(token)}`);
  if (!response.ok) {
    showMessage("This link is not valid. Please ask the artist for a new one.", "error");
    return;
  }

  const data = await response.json();
  document.getElementById("portal-title").textContent = `Commissions for ${data.clientName}`;
  document.title = `Commissions for ${data.clientName}`;
  document.getElementById("list").replaceChildren(...data.commissions.map((item) => commissionCard(item)));
  document.getElementById("empty").hidden = data.commissions.length > 0;
}

start().catch((err) => {
  console.error(err);
  showMessage("Could not load this page. Please try again.", "error");
});
