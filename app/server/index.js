// Commission tracker API.
// Runs on Google Cloud Run. Data lives in Firestore (Google Cloud),
// artwork files live in a private S3 bucket (AWS).

import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import express from "express";
import { Firestore, FieldValue } from "@google-cloud/firestore";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createRemoteJWKSet, jwtVerify } from "jose";

// Settings

// Plain settings: TENANT_ID, CLIENT_ID, GA_ID, S3_BUCKET, AWS_REGION
// Secrets (injected from Google Secret Manager by Cloud Run):
// AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, INTERNAL_SECRET

const PORT = process.env.PORT || 8080;
const TENANT_ID = process.env.TENANT_ID || "";
const CLIENT_ID = process.env.CLIENT_ID || "";
const GA_ID = process.env.GA_ID || "";
const S3_BUCKET = process.env.S3_BUCKET || "";
const AWS_REGION = process.env.AWS_REGION || "eu-north-1";
const INTERNAL_SECRET = process.env.INTERNAL_SECRET || "";

const STATUSES = ["waitlist", "in_progress", "delivered"]; // one at a time; "paid" is separate
const FILE_KINDS = ["showcase", "deliver"];
const UPLOAD_URL_SECONDS = 5 * 60;
const VIEW_URL_SECONDS = 15 * 60;

// Cloud clients

const db = new Firestore({ ignoreUndefinedProperties: true });
const commissions = db.collection("commissions");
const portalLinks = db.collection("portalLinks");

// The AWS SDK reads AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY by itself.
// The two checksum options keep browser uploads through signed links simple.
const s3 = new S3Client({
  region: AWS_REGION,
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
});

// Entra ID token validation

let jwks = null;
function getJwks() {
  if (!jwks) {
    jwks = createRemoteJWKSet(
      new URL(`https://login.microsoftonline.com/${TENANT_ID}/discovery/v2.0/keys`)
    );
  }
  return jwks;
}

async function requireUser(req, res, next) {
  if (!TENANT_ID || !CLIENT_ID) {
    return res.status(500).json({ error: "Sign-in is not configured on the server." });
  }
  const header = req.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return res.status(401).json({ error: "Missing token." });

  try {
    // Checks the signature, the issuer (our tenant), the audience (our app)
    // and the expiry time.
    const { payload } = await jwtVerify(token, getJwks(), {
      issuer: `https://login.microsoftonline.com/${TENANT_ID}/v2.0`,
      audience: CLIENT_ID,
    });
    req.userId = String(payload.oid || payload.sub);
    req.userName = payload.name || payload.preferred_username || "";
    next();
  } catch (err) {
    res.status(401).json({ error: "Invalid or expired token." });
  }
}

// Helpers

function cleanText(value, max) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, max);
}

function safeFileName(name) {
  const cleaned = String(name || "file")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(-120);
  return cleaned || "file";
}

function isDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function sameSecret(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

async function viewUrl(key) {
  return getSignedUrl(s3, new GetObjectCommand({ Bucket: S3_BUCKET, Key: key }), {
    expiresIn: VIEW_URL_SECONDS,
  });
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

// Status, payment and delivery date of a commission. Also understands records
// saved by earlier versions of the app (a single status, or a list of tags).
function readState(d) {
  let status = "in_progress";
  let paid = false;
  if (typeof d.paid === "boolean") {
    if (STATUSES.includes(d.status)) status = d.status;
    paid = d.paid;
  } else if (Array.isArray(d.tags)) {
    if (d.tags.includes("delivered")) status = "delivered";
    paid = d.tags.includes("paid");
  } else if (d.status === "delivered" || d.status === "paid") {
    status = "delivered";
    paid = d.status === "paid";
  }
  const deliveredDate = status === "delivered" && isDate(d.deliveredDate) ? d.deliveredDate : null;
  return { status, paid, deliveredDate };
}

function readFiles(d) {
  const files = { ...(d.files || {}) };
  if (d.fileKey) {
    files.legacy = {
      kind: "showcase",
      name: d.fileName,
      key: d.fileKey,
      contentType: d.contentType,
      size: d.fileSize,
      status: d.fileStatus === "processed" ? "processed" : "pending",
      createdAt: d.createdAt,
    };
  }
  return files;
}

async function toClient(doc, { includeNotes }) {
  const d = doc.data();
  const files = await Promise.all(
    Object.entries(readFiles(d))
      .sort((a, b) => String(a[1].createdAt).localeCompare(String(b[1].createdAt)))
      .map(async ([id, f]) => ({
        id,
        kind: FILE_KINDS.includes(f.kind) ? f.kind : "showcase",
        name: f.name || "file",
        size: f.size || null,
        contentType: f.contentType || null,
        status: f.status === "processed" ? "processed" : "pending",
        url: f.status === "processed" ? await viewUrl(f.key) : null,
      }))
  );
  const out = {
    id: doc.id,
    clientName: d.clientName,
    title: d.title,
    submissionDate: d.submissionDate,
    ...readState(d),
    files,
    createdAt: d.createdAt,
  };
  if (includeNotes) out.notes = d.notes || "";
  return out;
}

// Creates the record of a new file and a signed upload link for it.
async function newFile(ownerId, commissionId, body) {
  const name = cleanText(body.fileName, 200);
  if (!name) return null;
  const contentType = cleanText(body.fileType, 100) || "application/octet-stream";
  const kind = FILE_KINDS.includes(body.fileKind) ? body.fileKind : "showcase";
  const fileId = `f${crypto.randomBytes(6).toString("hex")}`;
  const key = `uploads/${ownerId}/${commissionId}/${fileId}-${safeFileName(name)}`;
  const uploadUrl = await getSignedUrl(
    s3,
    new PutObjectCommand({ Bucket: S3_BUCKET, Key: key, ContentType: contentType }),
    { expiresIn: UPLOAD_URL_SECONDS }
  );
  const record = { kind, name, key, contentType, status: "pending", createdAt: new Date().toISOString() };
  return { fileId, record, uploadUrl };
}

async function deleteFromS3(key) {
  try {
    await s3.send(new DeleteObjectCommand({ Bucket: S3_BUCKET, Key: key }));
  } catch (err) {
    console.error("Could not delete file from S3:", err.name);
  }
}

function sortNewestFirst(list) {
  return list.sort(
    (a, b) =>
      String(b.submissionDate).localeCompare(String(a.submissionDate)) ||
      String(b.createdAt).localeCompare(String(a.createdAt))
  );
}

async function getOwnedDoc(req, res) {
  const ref = commissions.doc(req.params.id);
  const snap = await ref.get();
  if (!snap.exists || snap.data().ownerId !== req.userId) {
    res.status(404).json({ error: "Not found." });
    return null;
  }
  return { ref, snap };
}

// App

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "100kb" }));

app.get("/healthz", (req, res) => res.json({ ok: true }));

// Public, non-secret settings the front end needs.
app.get("/api/config", (req, res) => {
  res.json({ tenantId: TENANT_ID, clientId: CLIENT_ID, gaId: GA_ID });
});

// List my commissions.
app.get("/api/commissions", requireUser, async (req, res) => {
  // Filter by owner only, then sort in code: no Firestore index needed.
  const snap = await commissions.where("ownerId", "==", req.userId).get();
  const items = await Promise.all(snap.docs.map((d) => toClient(d, { includeNotes: true })));
  res.json({ commissions: sortNewestFirst(items) });
});

// Create a commission. If a file name is sent, also return a signed upload link.
app.post("/api/commissions", requireUser, async (req, res) => {
  const body = req.body || {};
  const clientName = cleanText(body.clientName, 120);
  const title = cleanText(body.title, 200);
  const notes = cleanText(body.notes, 2000);
  const status = STATUSES.includes(body.status) ? body.status : "in_progress";
  const paid = body.paid === true;
  const submissionDate = body.submissionDate;

  if (!clientName || !title) {
    return res.status(400).json({ error: "Client name and title are required." });
  }
  if (!isDate(submissionDate)) {
    return res.status(400).json({ error: "Submission date must look like 2026-12-13." });
  }

  const ref = commissions.doc();
  const record = {
    ownerId: req.userId,
    clientName,
    title,
    notes,
    status,
    paid,
    submissionDate,
    files: {},
    createdAt: new Date().toISOString(),
  };
  if (status === "delivered") {
    record.deliveredDate = isDate(body.deliveredDate) ? body.deliveredDate : today();
  }

  let uploadUrl = null;
  const file = await newFile(req.userId, ref.id, body);
  if (file) {
    record.files[file.fileId] = file.record;
    uploadUrl = file.uploadUrl;
  }

  await ref.set(record);
  res.status(201).json({ id: ref.id, uploadUrl });
});

// Add a file to an existing commission (showcase or delivery).
app.post("/api/commissions/:id/files", requireUser, async (req, res) => {
  const found = await getOwnedDoc(req, res);
  if (!found) return;
  const file = await newFile(req.userId, found.ref.id, req.body || {});
  if (!file) return res.status(400).json({ error: "File name is required." });
  if (Object.keys(readFiles(found.snap.data())).length >= 30) {
    return res.status(400).json({ error: "This commission already has 30 files." });
  }
  await found.ref.update({ [`files.${file.fileId}`]: file.record });
  res.status(201).json({ fileId: file.fileId, uploadUrl: file.uploadUrl });
});

// Remove one file from a commission.
app.delete("/api/commissions/:id/files/:fileId", requireUser, async (req, res) => {
  const found = await getOwnedDoc(req, res);
  if (!found) return;
  const fileId = String(req.params.fileId);
  const file = readFiles(found.snap.data())[fileId];
  if (!file) return res.status(404).json({ error: "Not found." });

  await deleteFromS3(file.key);
  if (fileId === "legacy") {
    await found.ref.update({
      fileKey: FieldValue.delete(),
      fileName: FieldValue.delete(),
      fileSize: FieldValue.delete(),
      contentType: FieldValue.delete(),
      fileStatus: "none",
    });
  } else {
    await found.ref.update({ [`files.${fileId}`]: FieldValue.delete() });
  }
  res.json({ ok: true });
});

// Change details, status, payment or delivery date.
app.patch("/api/commissions/:id", requireUser, async (req, res) => {
  const found = await getOwnedDoc(req, res);
  if (!found) return;
  const body = req.body || {};
  const changes = {};

  // Status, payment and delivery date are saved together, so a record from an
  // earlier version of the app is brought to the current form on its first edit.
  if (body.status !== undefined || body.paid !== undefined || body.deliveredDate !== undefined) {
    const state = readState(found.snap.data());
    if (body.status !== undefined) {
      if (!STATUSES.includes(body.status)) return res.status(400).json({ error: "Unknown status." });
      state.status = body.status;
    }
    if (body.paid !== undefined) {
      if (typeof body.paid !== "boolean") return res.status(400).json({ error: "Paid must be true or false." });
      state.paid = body.paid;
    }
    if (body.deliveredDate !== undefined) {
      if (!isDate(body.deliveredDate)) {
        return res.status(400).json({ error: "Delivery date must look like 2026-12-13." });
      }
      state.deliveredDate = body.deliveredDate;
    }
    changes.status = state.status;
    changes.paid = state.paid;
    // The delivery date exists only while the status is "delivered".
    changes.deliveredDate = state.status === "delivered" ? state.deliveredDate || today() : FieldValue.delete();
    changes.tags = FieldValue.delete();
  }
  if (body.clientName !== undefined) {
    const v = cleanText(body.clientName, 120);
    if (!v) return res.status(400).json({ error: "Client name cannot be empty." });
    changes.clientName = v;
  }
  if (body.title !== undefined) {
    const v = cleanText(body.title, 200);
    if (!v) return res.status(400).json({ error: "Title cannot be empty." });
    changes.title = v;
  }
  if (body.notes !== undefined) changes.notes = cleanText(body.notes, 2000);
  if (body.submissionDate !== undefined) {
    if (!isDate(body.submissionDate)) {
      return res.status(400).json({ error: "Submission date must look like 2026-12-13." });
    }
    changes.submissionDate = body.submissionDate;
  }

  if (Object.keys(changes).length > 0) await found.ref.update(changes);
  res.json({ ok: true });
});

// Delete a commission and its files.
app.delete("/api/commissions/:id", requireUser, async (req, res) => {
  const found = await getOwnedDoc(req, res);
  if (!found) return;
  const files = Object.values(readFiles(found.snap.data()));
  await Promise.all(files.map((file) => deleteFromS3(file.key)));
  await found.ref.delete();
  res.json({ ok: true });
});

// Create (or reuse) a private read-only link for one client.
app.post("/api/portal-links", requireUser, async (req, res) => {
  const clientName = cleanText((req.body || {}).clientName, 120);
  if (!clientName) return res.status(400).json({ error: "Client name is required." });

  const existing = await portalLinks.where("ownerId", "==", req.userId).get();
  const match = existing.docs.find((d) => d.data().clientName === clientName);
  if (match) return res.json({ token: match.id });

  const token = crypto.randomBytes(32).toString("hex");
  await portalLinks.doc(token).set({
    ownerId: req.userId,
    clientName,
    createdAt: new Date().toISOString(),
  });
  res.status(201).json({ token });
});

// Client portal: no login, the long random token is the key. Read-only.
app.get("/api/portal/:token", async (req, res) => {
  const token = String(req.params.token || "");
  if (!/^[a-f0-9]{64}$/.test(token)) return res.status(404).json({ error: "Not found." });

  const link = await portalLinks.doc(token).get();
  if (!link.exists) return res.status(404).json({ error: "Not found." });
  const { ownerId, clientName } = link.data();

  const snap = await commissions.where("ownerId", "==", ownerId).get();
  const mine = snap.docs.filter((d) => d.data().clientName === clientName);
  const items = await Promise.all(mine.map((d) => toClient(d, { includeNotes: false })));
  res.json({ clientName, commissions: sortNewestFirst(items) });
});

// Called by the AWS Lambda function after a file lands in S3.
app.post("/internal/processed", async (req, res) => {
  const given = req.get("x-internal-secret") || "";
  if (!INTERNAL_SECRET || !sameSecret(given, INTERNAL_SECRET)) {
    return res.status(401).json({ error: "Unauthorized." });
  }

  const { key, size, contentType } = req.body || {};
  const parts = String(key || "").split("/");
  // Expected key: uploads/<ownerId>/<commissionId>/<fileId>-<fileName>
  if (parts.length !== 4 || parts[0] !== "uploads") {
    return res.status(400).json({ error: "Unexpected key." });
  }

  const ref = commissions.doc(parts[2]);
  const snap = await ref.get();
  if (!snap.exists) return res.status(404).json({ error: "No commission for this file." });
  const d = snap.data();
  const type = cleanText(contentType, 100);

  const entry = Object.entries(d.files || {}).find(([, file]) => file.key === key);
  if (entry) {
    const [fileId, file] = entry;
    await ref.update({
      [`files.${fileId}.status`]: "processed",
      [`files.${fileId}.size`]: Number(size) || 0,
      [`files.${fileId}.contentType`]: type || file.contentType,
    });
  } else if (d.fileKey === key) {
    // A file saved by the first version of the app.
    await ref.update({ fileStatus: "processed", fileSize: Number(size) || 0, contentType: type || d.contentType });
  } else {
    return res.status(404).json({ error: "No commission for this file." });
  }
  res.json({ ok: true });
});

// The built front end.
const here = path.dirname(fileURLToPath(import.meta.url));
app.use(express.static(path.join(here, "public")));

// Errors
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: "Something went wrong on the server." });
});

app.listen(PORT, () => {
  console.log(`Commission tracker listening on port ${PORT}`);
});
