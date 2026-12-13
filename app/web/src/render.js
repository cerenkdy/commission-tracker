// Small helpers shared by the artist page and the client portal.
// Everything is built with textContent, so user text can never run as HTML.

export const STATUS_LABELS = {
  in_progress: "In progress",
  delivered: "Delivered",
  paid: "Paid",
};

export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of [].concat(children)) {
    if (child) node.append(child);
  }
  return node;
}

export function formatDate(value) {
  const date = new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return value || "";
  return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export function formatSize(bytes) {
  if (!bytes) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function preview(item) {
  if (item.fileStatus === "pending") {
    return el("div", { class: "thumb placeholder", text: "Processing…" });
  }
  if (!item.fileUrl) {
    return el("div", { class: "thumb placeholder", text: "No file" });
  }
  if ((item.contentType || "").startsWith("image/")) {
    return el("a", { class: "thumb", href: item.fileUrl, target: "_blank", rel: "noopener" }, [
      el("img", { src: item.fileUrl, alt: item.title, loading: "lazy" }),
    ]);
  }
  return el("a", {
    class: "thumb placeholder",
    href: item.fileUrl,
    target: "_blank",
    rel: "noopener",
    text: "Open file",
  });
}

// extras: optional list of extra nodes (status picker, delete button...) for the artist page.
export function commissionCard(item, extras = []) {
  const fileLine = [item.fileName, formatSize(item.fileSize)].filter(Boolean).join(" · ");
  return el("article", { class: "card item" }, [
    preview(item),
    el("div", { class: "item-body" }, [
      el("div", { class: "item-top" }, [
        el("h3", { text: item.title }),
        el("span", { class: `badge ${item.status}`, text: STATUS_LABELS[item.status] || item.status }),
      ]),
      el("p", { class: "muted", text: `${item.clientName} · ${formatDate(item.submissionDate)}` }),
      item.notes ? el("p", { class: "notes", text: item.notes }) : null,
      fileLine ? el("p", { class: "muted small", text: fileLine }) : null,
      extras.length ? el("div", { class: "item-actions" }, extras) : null,
    ]),
  ]);
}

export function showMessage(text, kind = "info") {
  const box = document.getElementById("message");
  if (!box) return;
  box.textContent = text;
  box.className = `message ${kind}`;
  box.hidden = !text;
}
