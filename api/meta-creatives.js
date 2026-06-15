// api/meta-creatives.js
// Vercel Serverless Function — secure proxy to the Meta Ad Creatives API for the Campaigns tab.
//
// This is a NEW, self-contained endpoint. It does NOT touch api/meta.js (which keeps powering the
// Performance tab). It reuses the same META_ACCESS_TOKEN / META_AD_ACCOUNT_ID env vars — no new
// Meta credentials are required.
//
// Two modes:
//   GET /api/meta-creatives?campaign_id=<id>          (default)  -> full creative gallery for one campaign
//        { configured, ok, campaignId, creatives:[ { id, name, type, thumbnail, image, videoSource } ], fetchedAt }
//   GET /api/meta-creatives?resource=thumbnails                  -> one representative image per campaign
//        { configured, ok, thumbnails:{ "<campaign_id>": "<url>" }, fetchedAt }
//
// Image quality: we resolve full-resolution image URLs via the Ad Images edge (image_hash -> url)
// and request large thumbnails, instead of relying on Meta's tiny default thumbnail_url.

const GRAPH_VERSION = 'v21.0';
const GRAPH = 'https://graph.facebook.com/' + GRAPH_VERSION;

function norm(s) { return (s == null ? '' : String(s)).trim(); }

async function fetchJSON(url) {
  const r = await fetch(url);
  return r.json();
}

// Pull a usable thumbnail / image out of a creative's varied shapes.
function pickThumbnail(cr) {
  if (!cr) return '';
  if (cr.thumbnail_url) return cr.thumbnail_url;
  if (cr.image_url) return cr.image_url;
  const spec = cr.object_story_spec || {};
  const link = spec.link_data || {};
  const video = spec.video_data || {};
  if (link.picture) return link.picture;
  if (video.image_url) return video.image_url;
  return '';
}

// Find an image_hash anywhere in the creative (top-level or nested in object_story_spec).
function pickImageHash(cr) {
  if (!cr) return '';
  if (cr.image_hash) return cr.image_hash;
  const spec = cr.object_story_spec || {};
  const link = spec.link_data || {};
  if (link.image_hash) return link.image_hash;
  return '';
}

// Normalize one raw creative object into our clean shape. videoIds / imageHashes are collected so
// the caller can resolve playable sources and full-resolution images in batched Graph calls.
function normalizeCreative(cr, videoIds, imageHashes) {
  const spec = cr.object_story_spec || {};
  const videoId = cr.video_id || (spec.video_data && spec.video_data.video_id) || '';
  const isVideo = !!videoId || norm(cr.object_type).toUpperCase() === 'VIDEO';
  const imageHash = pickImageHash(cr);
  if (videoId) videoIds.add(videoId);
  if (imageHash) imageHashes.add(imageHash);
  return {
    id: cr.id,
    name: cr.name || cr.title || '(untitled creative)',
    type: isVideo ? 'video' : 'image',
    thumbnail: pickThumbnail(cr),       // medium preview (large thumbnail when available)
    image: cr.image_url || '',          // upgraded to full-resolution below when a hash resolves
    imageHash: imageHash || '',
    videoId: videoId || '',
    videoSource: ''                     // filled in later from the batched video lookup
  };
}

// Resolve image_hash -> full-resolution url via the Ad Images edge, in one batched call.
async function resolveImageUrls(token, acct, hashes) {
  const out = {};
  if (!hashes.length) return out;
  try {
    const url = GRAPH + '/act_' + acct + '/adimages?fields=hash,url,permalink_url&hashes=' +
      encodeURIComponent(JSON.stringify(hashes)) + '&access_token=' + encodeURIComponent(token);
    const data = await fetchJSON(url);
    for (const img of (data && data.data) || []) {
      if (img && img.hash) out[img.hash] = img.url || img.permalink_url || '';
    }
  } catch (e) { /* non-fatal */ }
  return out;
}

// Resolve video_id -> { source, picture } via one batched call.
async function resolveVideos(token, ids) {
  const out = {};
  if (!ids.length) return out;
  try {
    const url = GRAPH + '/?ids=' + encodeURIComponent(ids.join(',')) +
      '&fields=' + encodeURIComponent('source,picture') + '&access_token=' + encodeURIComponent(token);
    const data = await fetchJSON(url);
    if (data && !data.error) Object.assign(out, data);
  } catch (e) { /* non-fatal */ }
  return out;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 's-maxage=120, stale-while-revalidate=300');

  const token = process.env.META_ACCESS_TOKEN;
  const accountRaw = process.env.META_AD_ACCOUNT_ID;
  const q = (req.query) || {};
  const resource = norm(q.resource) || 'creatives';
  const campaignId = norm(q.campaign_id);

  if (!token || !accountRaw) {
    res.status(200).json({ configured: false, ok: false, error: 'META_ACCESS_TOKEN / META_AD_ACCOUNT_ID not set.', creatives: [], thumbnails: {} });
    return;
  }
  const acct = accountRaw.toString().replace(/^act_/, '');

  try {
    /* ---- Mode B: one representative thumbnail per campaign (for the card grid) ---- */
    if (resource === 'thumbnails') {
      const thumbnails = {};
      let url = GRAPH + '/act_' + acct + '/ads?fields=' +
        encodeURIComponent('campaign_id,creative{thumbnail_url,image_url}') +
        '&thumbnail_width=600&thumbnail_height=600&limit=500&access_token=' + encodeURIComponent(token);
      // Follow paging up to a few pages so large accounts are covered without unbounded loops.
      for (let page = 0; page < 6 && url; page++) {
        const data = await fetchJSON(url);
        if (data.error) {
          res.status(200).json({ configured: true, ok: false, error: data.error.message, thumbnails });
          return;
        }
        for (const ad of (data.data || [])) {
          const cid = ad.campaign_id;
          if (!cid || thumbnails[cid]) continue;            // keep first image found per campaign
          const cr = ad.creative || {};
          const img = cr.thumbnail_url || cr.image_url;
          if (img) thumbnails[cid] = img;
        }
        url = (data.paging && data.paging.next) || '';
      }
      res.status(200).json({ configured: true, ok: true, fetchedAt: new Date().toISOString(), count: Object.keys(thumbnails).length, thumbnails });
      return;
    }

    /* ---- Mode A (default): full creative gallery for one campaign ---- */
    if (!campaignId) {
      res.status(200).json({ configured: true, ok: false, error: 'Missing campaign_id.', creatives: [] });
      return;
    }

    const creativeFields = 'creative{id,name,title,thumbnail_url,image_url,image_hash,object_type,video_id,object_story_spec}';
    const url = GRAPH + '/' + encodeURIComponent(campaignId) + '/ads?fields=' +
      encodeURIComponent('name,' + creativeFields) +
      '&thumbnail_width=1080&thumbnail_height=1080&limit=200&access_token=' + encodeURIComponent(token);
    const data = await fetchJSON(url);
    if (data.error) {
      res.status(200).json({ configured: true, ok: false, campaignId, error: data.error.message, creatives: [] });
      return;
    }

    // De-duplicate creatives across ads (many ads can share one creative).
    const byId = new Map();
    const videoIds = new Set();
    const imageHashes = new Set();
    for (const ad of (data.data || [])) {
      const cr = ad.creative;
      if (!cr || !cr.id || byId.has(cr.id)) continue;
      byId.set(cr.id, normalizeCreative(cr, videoIds, imageHashes));
    }
    const creatives = Array.from(byId.values());

    // Resolve full-resolution images + playable video sources in parallel batched calls.
    const [imgUrls, videos] = await Promise.all([
      resolveImageUrls(token, acct, Array.from(imageHashes)),
      resolveVideos(token, Array.from(videoIds))
    ]);

    for (const c of creatives) {
      // Prefer the full-resolution image from the Ad Images edge; fall back to the creative's own image_url.
      if (c.imageHash && imgUrls[c.imageHash]) c.image = imgUrls[c.imageHash];
      if (!c.image) c.image = c.thumbnail;
      if (c.videoId && videos[c.videoId]) {
        c.videoSource = videos[c.videoId].source || '';
        if (videos[c.videoId].picture) c.thumbnail = videos[c.videoId].picture; // larger video poster
        if (!c.image) c.image = c.thumbnail;
      }
      delete c.imageHash;
    }

    res.status(200).json({ configured: true, ok: true, campaignId, fetchedAt: new Date().toISOString(), count: creatives.length, creatives });
  } catch (e) {
    res.status(200).json({ configured: true, ok: false, campaignId, error: String(e && e.message ? e.message : e), creatives: [], thumbnails: {} });
  }
};

// Exported for unit testing
module.exports._test = { norm, pickThumbnail, pickImageHash, normalizeCreative };
