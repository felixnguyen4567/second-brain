#!/usr/bin/env node
/**
 * Felix AI Content OS v4.0 — Autonomous 24/7 Cloud Queue Worker
 *
 * Runs on GitHub Actions every 15 minutes (or manually via --dry-run locally).
 * Works completely independently even when the MacBook is closed or powered off.
 *
 * Required Env Vars (GitHub Actions Secrets):
 *   SUPABASE_URL
 *   SUPABASE_SERVICE_ROLE_KEY
 * Optional Platform Secrets (worker publishes to whichever platforms are configured):
 *   FB_PAGE_ID, FB_PAGE_ACCESS_TOKEN
 *   IG_BUSINESS_ACCOUNT_ID
 *   LINKEDIN_ACCESS_TOKEN, LINKEDIN_PERSON_URN
 *   THREADS_USER_ID, THREADS_ACCESS_TOKEN
 */

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const IS_DRY_RUN = process.argv.includes('--dry-run');

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('❌ CRITICAL: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function supaFetch(endpoint, options = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${endpoint}`, {
    ...options,
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Supabase ${endpoint} HTTP ${res.status}: ${txt.slice(0, 200)}`);
  }
  const ct = res.headers.get('content-type') || '';
  return ct.includes('application/json') ? res.json() : null;
}

async function publishFacebookWithFirstComment(job) {
  const pageId = process.env.FB_PAGE_ID;
  const token = process.env.FB_PAGE_ACCESS_TOKEN;
  if (!pageId || !token) return { status: 'skipped', reason: 'Missing FB_PAGE_ID/FB_PAGE_ACCESS_TOKEN' };

  const message = job.content_fb_vi || job.content_fb_en;
  if (!message) return { status: 'skipped', reason: 'Empty FB content' };

  let postId = null;
  if (job.cover_vi_url) {
    const res = await fetch(`https://graph.facebook.com/v21.0/${pageId}/photos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: job.cover_vi_url,
        caption: message,
        access_token: token
      })
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(`FB photo failed: ${JSON.stringify(data.error || data)}`);
    postId = data.post_id || data.id;
  } else {
    const res = await fetch(`https://graph.facebook.com/v21.0/${pageId}/feed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, access_token: token })
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(`FB feed failed: ${JSON.stringify(data.error || data)}`);
    postId = data.id;
  }

  let firstCommentStatus = 'skipped';
  let firstCommentError = null;
  if (postId && job.first_comment_vi) {
    await sleep(4000);
    try {
      const cRes = await fetch(`https://graph.facebook.com/v21.0/${postId}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: job.first_comment_vi,
          access_token: token
        })
      });
      const cData = await cRes.json();
      if (cRes.ok && !cData.error) {
        firstCommentStatus = 'posted';
      } else {
        firstCommentStatus = 'failed';
        firstCommentError = cData?.error?.message || `HTTP ${cRes.status}`;
        console.warn(`   ⚠️ FB first comment failed on ${postId}: ${firstCommentError}`);
      }
    } catch (err) {
      firstCommentStatus = 'failed';
      firstCommentError = err.message;
      console.warn(`   ⚠️ FB first comment error on ${postId}: ${firstCommentError}`);
    }
  }

  return { status: 'published', postId, firstCommentStatus, ...(firstCommentError ? { firstCommentError } : {}) };
}

async function publishInstagram(job) {
  const igId = process.env.IG_BUSINESS_ACCOUNT_ID;
  const token = process.env.FB_PAGE_ACCESS_TOKEN;
  if (!igId || !token) return { status: 'skipped', reason: 'Missing IG_BUSINESS_ACCOUNT_ID/FB_PAGE_ACCESS_TOKEN' };
  const imageUrl = job.cover_en_url || job.cover_vi_url;
  if (!imageUrl || !job.content_ig) return { status: 'skipped', reason: 'Missing IG cover or caption' };

  const createRes = await fetch(`https://graph.facebook.com/v21.0/${igId}/media`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      image_url: imageUrl,
      caption: job.content_ig,
      access_token: token
    })
  });
  const created = await createRes.json();
  if (!createRes.ok || !created.id) throw new Error(`IG container failed: ${JSON.stringify(created)}`);

  await sleep(5000);
  const pubRes = await fetch(`https://graph.facebook.com/v21.0/${igId}/media_publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      creation_id: created.id,
      access_token: token
    })
  });
  const published = await pubRes.json();
  if (!pubRes.ok || !published.id) throw new Error(`IG publish failed: ${JSON.stringify(published)}`);

  return { status: 'published', postId: published.id };
}

async function uploadLinkedInImage(token, personUrn, imageUrl) {
  let uploadUrl = '';
  let assetUrn = '';

  // Step 1: Register image upload via LinkedIn Assets API (works with w_member_social)
  const registerRes = await fetch('https://api.linkedin.com/v2/assets?action=registerUpload', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Restli-Protocol-Version': '2.0.0',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      registerUploadRequest: {
        recipes: ['urn:li:digitalmediaRecipe:feedshare-image'],
        owner: personUrn,
        serviceRelationships: [
          {
            relationshipType: 'OWNER',
            identifier: 'urn:li:userGeneratedContent'
          }
        ]
      }
    })
  });

  if (registerRes.ok) {
    const registerData = await registerRes.json();
    const mechanism = registerData?.value?.uploadMechanism || {};
    const uploadObj =
      mechanism['com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest'] ||
      mechanism['com.linkedin.digitalmedia.uploading.MediaUploadMechanism'];
    uploadUrl = uploadObj?.uploadUrl || '';
    assetUrn = registerData?.value?.asset || '';
  }

  // Fallback: LinkedIn modern REST Images API
  if (!uploadUrl || !assetUrn) {
    const d = new Date();
    d.setUTCMonth(d.getUTCMonth() - 1);
    const liVer = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const modernRes = await fetch('https://api.linkedin.com/rest/images?action=initializeUpload', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Restli-Protocol-Version': '2.0.0',
        'Content-Type': 'application/json',
        'LinkedIn-Version': liVer
      },
      body: JSON.stringify({ initializeUploadRequest: { owner: personUrn } })
    });
    if (!modernRes.ok) {
      const errTxt = await modernRes.text().catch(() => '');
      throw new Error(`LinkedIn registerUpload failed: HTTP ${registerRes.status} / REST HTTP ${modernRes.status} ${errTxt.slice(0, 120)}`);
    }
    const modernData = await modernRes.json();
    uploadUrl = modernData?.value?.uploadUrl || '';
    assetUrn = modernData?.value?.image || '';
  }

  if (!uploadUrl || !assetUrn) {
    throw new Error('LinkedIn registerUpload returned empty uploadUrl or assetUrn');
  }

  // Step 2: Download public cover image from Supabase Storage
  const imgRes = await fetch(imageUrl);
  if (!imgRes.ok) {
    throw new Error(`Failed to fetch cover image (${imgRes.status}): ${imageUrl}`);
  }
  const imgBuf = Buffer.from(await imgRes.arrayBuffer());
  if (imgBuf.length < 1024) {
    throw new Error(`Cover image too small (${imgBuf.length} bytes): ${imageUrl}`);
  }

  // Step 3: PUT image binary to LinkedIn uploadUrl
  const uploadRes = await fetch(uploadUrl, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/octet-stream'
    },
    body: imgBuf
  });
  if (!uploadRes.ok) {
    const errTxt = await uploadRes.text().catch(() => '');
    throw new Error(`LinkedIn image binary PUT failed HTTP ${uploadRes.status}: ${errTxt.slice(0, 120)}`);
  }

  // Give LinkedIn's asset pipeline a moment to mark the asset READY
  await sleep(1500);
  return assetUrn;
}

async function publishLinkedIn(job) {
  const token = process.env.LINKEDIN_ACCESS_TOKEN;
  const personUrn = process.env.LINKEDIN_PERSON_URN;
  if (!token || !personUrn) return { status: 'skipped', reason: 'Missing LINKEDIN_ACCESS_TOKEN/LINKEDIN_PERSON_URN' };
  if (!job.content_li) return { status: 'skipped', reason: 'Empty LinkedIn content' };

  const imageUrl = job.cover_en_url || job.cover_vi_url;
  let assetUrn = null;
  let imageWarning = null;

  if (imageUrl) {
    try {
      assetUrn = await uploadLinkedInImage(token, personUrn, imageUrl);
    } catch (err) {
      imageWarning = err.message;
      console.warn(`   ⚠️ LinkedIn image upload failed for Job #${job.id}, falling back: ${err.message}`);
    }
  }

  const shareContent = {
    shareCommentary: { text: job.content_li },
    shareMediaCategory: assetUrn ? 'IMAGE' : job.source_url ? 'ARTICLE' : 'NONE'
  };

  if (assetUrn) {
    shareContent.media = [
      {
        status: 'READY',
        description: { text: (job.title || 'Felix AI Tech Briefing').slice(0, 200) },
        media: assetUrn,
        title: { text: (job.title || 'Felix AI Tech Briefing').slice(0, 120) }
      }
    ];
  } else if (job.source_url) {
    shareContent.media = [
      {
        status: 'READY',
        originalUrl: job.source_url,
        title: { text: (job.title || 'Felix AI Tech Briefing').slice(0, 120) }
      }
    ];
  }

  const res = await fetch('https://api.linkedin.com/v2/ugcPosts', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-Restli-Protocol-Version': '2.0.0'
    },
    body: JSON.stringify({
      author: personUrn,
      lifecycleState: 'PUBLISHED',
      specificContent: {
        'com.linkedin.ugc.ShareContent': shareContent
      },
      visibility: { 'com.linkedin.ugc.MemberNetworkVisibility': 'PUBLIC' }
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`LinkedIn failed HTTP ${res.status}: ${JSON.stringify(data).slice(0, 200)}`);
  return {
    status: 'published',
    postId: data.id || res.headers.get('x-restli-id') || 'ok',
    mediaType: shareContent.shareMediaCategory,
    ...(assetUrn ? { assetUrn } : {}),
    ...(imageWarning ? { imageWarning } : {})
  };
}

async function publishThreads(job) {
  const userId = process.env.THREADS_USER_ID;
  const token = process.env.THREADS_ACCESS_TOKEN;
  if (!userId || !token) return { status: 'skipped', reason: 'Missing THREADS_USER_ID/THREADS_ACCESS_TOKEN' };
  if (!job.content_threads) return { status: 'skipped', reason: 'Empty Threads content' };

  const parts = job.content_threads.split(/\n---\n/).map((p) => p.trim()).filter(Boolean);
  let replyToId = null;
  let rootId = null;

  for (let i = 0; i < parts.length; i++) {
    const body = {
      media_type: i === 0 && job.cover_vi_url ? 'IMAGE' : 'TEXT',
      text: parts[i].slice(0, 490),
      access_token: token
    };
    if (i === 0 && job.cover_vi_url) body.image_url = job.cover_vi_url;
    if (replyToId) body.reply_to_id = replyToId;

    const cRes = await fetch(`https://graph.threads.net/v1.0/${userId}/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const created = await cRes.json();
    if (!cRes.ok || !created.id) throw new Error(`Threads part ${i + 1} container failed: ${JSON.stringify(created)}`);

    await sleep(3000);
    const pRes = await fetch(`https://graph.threads.net/v1.0/${userId}/threads_publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ creation_id: created.id, access_token: token })
    });
    const published = await pRes.json();
    if (!pRes.ok || !published.id) throw new Error(`Threads part ${i + 1} publish failed: ${JSON.stringify(published)}`);

    replyToId = published.id;
    if (!rootId) rootId = published.id;
  }

  return { status: 'published', postId: rootId, parts: parts.length };
}

async function processJob(job) {
  console.log(`🚀 Processing Cloud Job #${job.id} (local_post #${job.local_post_id}): ${job.title}`);
  if (IS_DRY_RUN) {
    console.log(`   [DRY RUN] Would publish to: ${(job.platforms || []).join(', ')} (scheduled: ${job.scheduled_at})`);
    return;
  }

  await supaFetch(`cloud_publish_queue?id=eq.${job.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'processing', updated_at: new Date().toISOString() })
  });

  const platforms = Array.isArray(job.platforms) ? job.platforms : ['fb'];
  const results = {};
  const errors = [];
  let firstCommentStatus = 'skipped';

  for (const p of platforms) {
    try {
      if (p === 'fb') {
        const r = await publishFacebookWithFirstComment(job);
        results.fb = r;
        if (r.firstCommentStatus) firstCommentStatus = r.firstCommentStatus;
      } else if (p === 'ig') {
        results.ig = await publishInstagram(job);
      } else if (p === 'li') {
        results.li = await publishLinkedIn(job);
      } else if (p === 'threads') {
        results.threads = await publishThreads(job);
      }
    } catch (err) {
      results[p] = { status: 'failed', error: err.message };
      errors.push(`${p}: ${err.message}`);
    }
  }

  const anyPublished = Object.values(results).some((r) => r && r.status === 'published');
  const nextRetry = (job.retry_count || 0) + 1;
  const finalStatus = anyPublished
    ? 'published'
    : errors.length > 0 && nextRetry < 3
      ? 'queued'
      : 'failed';

  await supaFetch(`cloud_publish_queue?id=eq.${job.id}`, {
    method: 'PATCH',
    body: JSON.stringify({
      status: finalStatus,
      platform_results: results,
      first_comment_status: firstCommentStatus,
      retry_count: errors.length > 0 ? nextRetry : job.retry_count || 0,
      last_error: errors.length ? errors.join(' | ').slice(0, 400) : null,
      published_at: anyPublished ? new Date().toISOString() : null,
      updated_at: new Date().toISOString()
    })
  });

  console.log(`   ✅ Job #${job.id} -> ${finalStatus} (first_comment: ${firstCommentStatus})`);
}

async function main() {
  const nowIso = new Date().toISOString();
  const dueJobs = await supaFetch(
    `cloud_publish_queue?status=eq.queued&scheduled_at=lte.${encodeURIComponent(nowIso)}&order=scheduled_at.asc&limit=3`
  );

  if (!dueJobs || dueJobs.length === 0) {
    console.log(`ℹ️ No due jobs at ${nowIso}.`);
    return;
  }

  console.log(`📬 Found ${dueJobs.length} due job(s) to publish.`);
  for (const job of dueJobs) {
    await processJob(job);
  }
}

main().catch((err) => {
  console.error('❌ Cloud Queue Worker error:', err.message);
  process.exit(1);
});
