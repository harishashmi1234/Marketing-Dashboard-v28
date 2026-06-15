// api/graph.js
// Vercel Serverless Function — secure proxy to the SharePoint "campaign brief index" Excel file.
//
// This is a NEW, self-contained integration used only by the Campaigns tab. It reads a simple
// two-column Excel file (campaign_id | brief_url) from SharePoint via the Microsoft Graph API
// and returns a { campaign_id -> brief_url } map. The Campaigns tab joins this with the live
// Meta campaign list (by Campaign ID) to show an "Open Brief →" button per campaign.
//
// The client secret is read from server-side environment variables and is NEVER sent to the
// browser. Configure these in Vercel → Project → Settings → Environment Variables (or .env.local
// for local `node server.js` dev):
//   GRAPH_TENANT_ID       Microsoft 365 tenant ID (or domain)
//   GRAPH_CLIENT_ID       Azure AD app registration's Application (client) ID
//   GRAPH_CLIENT_SECRET   a client secret for that app (needs Files.Read.All / Sites.Read.All)
//   SHAREPOINT_SITE_ID    the SharePoint site ID hosting the Excel file
//   EXCEL_FILE_ID         the drive item ID of the Excel file
//   EXCEL_SHEET_NAME      worksheet/tab name (default: Sheet1)
//
// Endpoint:
//   GET /api/graph?resource=briefs   -> { configured, ok, briefs:{ "<campaign_id>": "<url>" }, count, fetchedAt }

/* ---------- pure helpers (unit-tested) ---------- */
function norm(s) { return (s == null ? '' : String(s)).trim(); }
function lc(s) { return norm(s).toLowerCase(); }

// Find the index of the first header matching any alias (case-insensitive, substring-tolerant).
function findCol(headers, aliases) {
  const H = (headers || []).map(lc);
  for (const a of aliases) {
    const exact = H.indexOf(a);
    if (exact >= 0) return exact;
  }
  for (let i = 0; i < H.length; i++) { if (aliases.some((a) => H[i].includes(a))) return i; }
  return -1;
}

// Turn the worksheet's 2D value array into a { campaign_id -> brief_url } map.
// Row 0 is assumed to be the header row. Tolerant to column order and header spelling.
function briefsFromValues(values) {
  if (!Array.isArray(values) || values.length < 2) return {};
  const headers = (values[0] || []).map(norm);
  let idCol = findCol(headers, ['campaign_id', 'campaign id', 'campaignid', 'id']);
  let urlCol = findCol(headers, ['brief_url', 'brief url', 'briefurl', 'brief', 'url', 'link']);
  // Fall back to positional (col 0 = id, col 1 = url) if headers are unrecognized.
  if (idCol < 0) idCol = 0;
  if (urlCol < 0) urlCol = 1;
  const map = {};
  for (let r = 1; r < values.length; r++) {
    const row = values[r] || [];
    const id = norm(row[idCol]);
    const url = norm(row[urlCol]);
    if (id && url) map[id] = url;
  }
  return map;
}

/* ---------- Microsoft Graph (SharePoint Excel) ---------- */
async function graphToken(tenant, clientId, clientSecret) {
  const body = 'client_id=' + encodeURIComponent(clientId) +
    '&client_secret=' + encodeURIComponent(clientSecret) +
    '&scope=' + encodeURIComponent('https://graph.microsoft.com/.default') +
    '&grant_type=client_credentials';
  const r = await fetch('https://login.microsoftonline.com/' + encodeURIComponent(tenant) + '/oauth2/v2.0/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    throw new Error(String(j.error_description || j.error || 'Microsoft Graph auth failed').split('\n')[0]);
  }
  return j.access_token;
}

// Read the used range of the given worksheet inside the Excel file living on a SharePoint site.
async function graphReadSheet(token, siteId, fileId, sheetName) {
  const h = { Authorization: 'Bearer ' + token };
  const base = 'https://graph.microsoft.com/v1.0/sites/' + encodeURIComponent(siteId) +
    '/drive/items/' + encodeURIComponent(fileId) + '/workbook';
  const url = base + "/worksheets('" + encodeURIComponent(sheetName) + "')/usedRange?$select=text,values";
  const r = await fetch(url, { headers: h });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || 'Could not read the SharePoint worksheet');
  // Prefer formatted text (so links/ids show exactly as typed); fall back to raw values.
  const text = j.text, values = j.values;
  if (Array.isArray(text) && text.length) return text;
  return Array.isArray(values) ? values.map((row) => row.map((c) => (c == null ? '' : String(c)))) : [];
}

/* ---------- token cache (survives warm serverless invocations) ---------- */
let _tokenCache = { token: null, exp: 0 };
async function cachedToken(tenant, clientId, clientSecret) {
  const now = Date.now();
  if (_tokenCache.token && now < _tokenCache.exp) return _tokenCache.token;
  const token = await graphToken(tenant, clientId, clientSecret);
  _tokenCache = { token, exp: now + 50 * 60 * 1000 }; // tokens last ~60 min; refresh a little early
  return token;
}

/* ---------- handler ---------- */
module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 's-maxage=120, stale-while-revalidate=300');

  const cfg = {
    tenant: process.env.GRAPH_TENANT_ID,
    clientId: process.env.GRAPH_CLIENT_ID,
    clientSecret: process.env.GRAPH_CLIENT_SECRET,
    siteId: process.env.SHAREPOINT_SITE_ID,
    fileId: process.env.EXCEL_FILE_ID,
    sheet: process.env.EXCEL_SHEET_NAME || 'Sheet1'
  };
  const configured = cfg.tenant && cfg.clientId && cfg.clientSecret && cfg.siteId && cfg.fileId;

  if (!configured) {
    res.status(200).json({
      configured: false, ok: false,
      error: 'Set GRAPH_TENANT_ID, GRAPH_CLIENT_ID, GRAPH_CLIENT_SECRET, SHAREPOINT_SITE_ID and EXCEL_FILE_ID in your environment variables to link campaign briefs from SharePoint.',
      briefs: {}
    });
    return;
  }

  try {
    const token = await cachedToken(cfg.tenant, cfg.clientId, cfg.clientSecret);
    const values = await graphReadSheet(token, cfg.siteId, cfg.fileId, cfg.sheet);
    const briefs = briefsFromValues(values);
    res.status(200).json({ configured: true, ok: true, sheet: cfg.sheet, fetchedAt: new Date().toISOString(), count: Object.keys(briefs).length, briefs });
  } catch (e) {
    res.status(200).json({ configured: true, ok: false, error: String(e && e.message ? e.message : e), briefs: {} });
  }
};

// Exported for unit testing
module.exports._test = { norm, lc, findCol, briefsFromValues };
