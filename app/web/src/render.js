// Small helpers shared by the artist page and the client portal.
// Everything is built with textContent, so user text can never run as HTML.

export const STATUS_LABELS = {
  waitlist: "Waitlist",
  in_progress: "In progress",
  delivered: "Delivered",
};

export const KIND_LABELS = {
  showcase: "Showcase",
  deliver: "Delivery",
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

const isImage = (file) => file.url && (file.contentType || "").startsWith("image/");

// The picture on the card: the first showcase image, else any image.
function preview(item) {
  const files = item.files || [];
  const image = files.find((f) => f.kind === "showcase" && isImage(f)) || files.find(isImage);
  if (image) {
    return el("a", { class: "thumb", href: image.url, target: "_blank", rel: "noopener" }, [
      el("img", { src: image.url, alt: item.title, loading: "lazy" }),
    ]);
  }
  if (files.some((f) => f.status === "pending")) {
    return el("div", { class: "thumb placeholder", text: "Processing…" });
  }
  return el("div", { class: "thumb placeholder", text: files.length ? "No preview" : "No file" });
}

function fileEntry(file, onRemoveFile) {
  const size = formatSize(file.size);
  const label = size ? `${file.name} (${size})` : file.name;
  const name = file.url
    ? el("a", { href: file.url, target: "_blank", rel: "noopener", text: label })
    : el("span", { class: "muted", text: `${file.name} (processing…)` });
  const remove = onRemoveFile
    ? el("button", {
        class: "file-remove",
        type: "button",
        title: "Remove this file",
        "aria-label": `Remove ${file.name}`,
        text: "×",
        onclick: () => onRemoveFile(file),
      })
    : null;
  return el("span", { class: "file" }, [name, remove]);
}

function fileGroups(item, onRemoveFile) {
  const groups = Object.entries(KIND_LABELS)
    .map(([kind, label]) => {
      const files = (item.files || []).filter((f) => f.kind === kind);
      if (!files.length) return null;
      return el("div", { class: "file-group" }, [
        el("span", { class: "kind", text: `${label}:` }),
        ...files.map((f) => fileEntry(f, onRemoveFile)),
      ]);
    })
    .filter(Boolean);
  return groups.length ? el("div", { class: "files" }, groups) : null;
}

// options.actions: extra nodes under the card (artist page only).
// options.onRemoveFile: shows a remove button next to each file (artist page only).
export function commissionCard(item, options = {}) {
  const actions = options.actions || [];
  const badges = [
    el("span", { class: `badge ${item.status}`, text: STATUS_LABELS[item.status] || item.status }),
    el("span", { class: `badge ${item.paid ? "paid" : "unpaid"}`, text: item.paid ? "Paid" : "Unpaid" }),
  ];
  const dates = [`Submitted ${formatDate(item.submissionDate)}`];
  if (item.deliveredDate) dates.push(`Delivered ${formatDate(item.deliveredDate)}`);
  return el("article", { class: "card item" }, [
    preview(item),
    el("div", { class: "item-body" }, [
      el("div", { class: "item-top" }, [el("h3", { text: item.title }), el("div", { class: "badges" }, badges)]),
      el("p", { class: "muted", text: [item.clientName, ...dates].join(" · ") }),
      item.notes ? el("p", { class: "notes", text: item.notes }) : null,
      fileGroups(item, options.onRemoveFile),
      ...actions,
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
