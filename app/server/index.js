// Commission tracker API.
// Runs on Google Cloud Run. Data lives in Firestore (Google Cloud),
// artwork files live in a private S3 bucket (AWS).

import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import express from "express";
import { Firestore } from "@google-cloud/firestore";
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

const STATUSES = ["in_progress", "delivered", "paid"];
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

async function toClient(doc, { includeNotes }) {
  const d = doc.data();
  const out = {
    id: doc.id,
    clientName: d.clientName,
    title: d.title,
    submissionDate: d.submissionDate,
    status: d.status,
    fileName: d.fileName || null,
    fileStatus: d.fileStatus || "none",
    fileSize: d.fileSize || null,
    contentType: d.contentType || null,
    createdAt: d.createdAt,
  };
  if (includeNotes) out.notes = d.notes || "";
  if (d.fileKey && d.fileStatus === "processed") {
    out.fileUrl = await viewUrl(d.fileKey);
  }
  return out;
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
    submissionDate,
    fileStatus: "none",
    createdAt: new Date().toISOString(),
  };

  let uploadUrl = null;
  const fileName = cleanText(body.fileName, 200);
  if (fileName) {
    const contentType = cleanText(body.fileType, 100) || "application/octet-stream";
    const key = `uploads/${req.userId}/${ref.id}/${safeFileName(fileName)}`;
    record.fileKey = key;
    record.fileName = fileName;
    record.contentType = contentType;
    record.fileStatus = "pending";
    uploadUrl = await getSignedUrl(
      s3,
      new PutObjectCommand({ Bucket: S3_BUCKET, Key: key, ContentType: contentType }),
      { expiresIn: UPLOAD_URL_SECONDS }
    );
  }

  await ref.set(record);
  res.status(201).json({ id: ref.id, uploadUrl });
});

// Change details or status.
app.patch("/api/commissions/:id", requireUser, async (req, res) => {
  const found = await getOwnedDoc(req, res);
  if (!found) return;
  const body = req.body || {};
  const changes = {};

  if (body.status !== undefined) {
    if (!STATUSES.includes(body.status)) {
      return res.status(400).json({ error: "Unknown status." });
    }
    changes.status = body.status;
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

// Delete a commission and its file.
app.delete("/api/commissions/:id", requireUser, async (req, res) => {
  const found = await getOwnedDoc(req, res);
  if (!found) return;
  const key = found.snap.data().fileKey;
  if (key) {
    try {
      await s3.send(new DeleteObjectCommand({ Bucket: S3_BUCKET, Key: key }));
    } catch (err) {
      console.error("Could not delete file from S3:", err.name);
    }
  }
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
  // Expected key: uploads/<ownerId>/<commissionId>/<fileName>
  if (parts.length !== 4 || parts[0] !== "uploads") {
    return res.status(400).json({ error: "Unexpected key." });
  }

  const ref = commissions.doc(parts[2]);
  const snap = await ref.get();
  if (!snap.exists || snap.data().fileKey !== key) {
    return res.status(404).json({ error: "No commission for this file." });
  }

  await ref.update({
    fileStatus: "processed",
    fileSize: Number(size) || 0,
    contentType: cleanText(contentType, 100) || snap.data().contentType,
    processedAt: new Date().toISOString(),
  });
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
