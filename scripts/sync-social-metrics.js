#!/usr/bin/env node
/**
 * Felix AI Content OS v4.0 — 24/7 Social Analytics Sync Worker (Phase 3)
 *
 * Runs nightly on GitHub Actions (23:00 ACST / 13:30 UTC) to pull engagement
 * metrics (likes, comments, shares, impressions) from Meta Graph API & Threads
 * for posts published via cloud_publish_queue in the last 14 days, and stores
 * them in Supabase `cloud_post_metrics`.
 */

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const FB_TOKEN = process.env.FB_PAGE_ACCESS_TOKEN || '';
const THREADS_TOKEN = process.env.THREADS_ACCESS_TOKEN || '';
const LINKEDIN_TOKEN = process.env.LINKEDIN_ACCESS_TOKEN || '';

function getActiveLinkedInVersion() {
  // LinkedIn REST API versions are rolling YYYYMM; previous month is always active
  const d = new Date();
  d.setUTCMonth(d.getUTCMonth() - 1);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('❌ CRITICAL: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.');
  process.exit(1);
}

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
    throw new Error(`Supabase ${endpoint} HTTP ${res.status}: ${txt.slice(0, 180)}`);
  }
  const ct = res.headers.get('content-type') || '';
  return ct.includes('application/json') ? res.json() : null;
}

async function fetchFacebookMetrics(postId) {
  if (!FB_TOKEN || !postId) return null;
  try {
    const res = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(postId)}?fields=likes.summary(true),comments.summary(true),shares&access_token=${encodeURIComponent(FB_TOKEN)}`
    );
    if (!res.ok) return null;
    const data = await res.json();
    const likes = data.likes?.summary?.total_count || 0;
    const comments = data.comments?.summary?.total_count || 0;
    const shares = data.shares?.count || 0;
    return { impressions: 0, likes, comments, shares };
  } catch {
    return null;
  }
}

async function fetchInstagramMetrics(postId) {
  if (!FB_TOKEN || !postId) return null;
  try {
    const res = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(postId)}?fields=like_count,comments_count&access_token=${encodeURIComponent(FB_TOKEN)}`
    );
    if (!res.ok) return null;
    const data = await res.json();
    return {
      impressions: 0,
      likes: data.like_count || 0,
      comments: data.comments_count || 0,
      shares: 0
    };
  } catch {
    return null;
  }
}

async function fetchThreadsMetrics(postId) {
  if (!THREADS_TOKEN || !postId) return null;
  try {
    const res = await fetch(
      `https://graph.threads.net/v1.0/${encodeURIComponent(postId)}/insights?metric=views,likes,replies,reposts&access_token=${encodeURIComponent(THREADS_TOKEN)}`
    );
    if (!res.ok) return null;
    const data = await res.json();
    const byName = {};
    for (const item of data.data || []) {
      byName[item.name] = item.values?.[0]?.value || item.total_value?.value || 0;
    }
    return {
      impressions: byName.views || 0,
      likes: byName.likes || 0,
      comments: byName.replies || 0,
      shares: byName.reposts || 0
    };
  } catch {
    return null;
  }
}

let linkedInScopeWarned = false;

async function fetchLinkedInMetrics(postUrn) {
  if (!LINKEDIN_TOKEN || !postUrn) return null;
  const ver = getActiveLinkedInVersion();
  const headers = {
    Authorization: `Bearer ${LINKEDIN_TOKEN}`,
    'Linkedin-Version': ver,
    'X-Restli-Protocol-Version': '2.0.0'
  };
  const encUrn = encodeURIComponent(postUrn);
  const entityKey = postUrn.includes(':ugcPost:') ? 'ugc' : 'share';

  try {
    // Primary: Member Creator Post Analytics API (requires r_member_postAnalytics)
    const queryTypes = ['IMPRESSION', 'REACTION', 'COMMENT', 'RESHARE'];
    const totals = { IMPRESSION: 0, REACTION: 0, COMMENT: 0, RESHARE: 0 };
    let analyticsOk = false;

    for (const qt of queryTypes) {
      const url = `https://api.linkedin.com/rest/memberCreatorPostAnalytics?q=entity&entity=(${entityKey}:${encUrn})&queryType=${qt}`;
      const res = await fetch(url, { headers });
      if (res.status === 403) {
        analyticsOk = false;
        break;
      }
      if (res.ok) {
        const data = await res.json();
        totals[qt] = (data.elements || []).reduce((sum, el) => sum + (Number(el.count) || 0), 0);
        analyticsOk = true;
      }
    }

    if (analyticsOk) {
      return {
        impressions: totals.IMPRESSION,
        likes: totals.REACTION,
        comments: totals.COMMENT,
        shares: totals.RESHARE
      };
    }

    // Fallback: Social Metadata API (requires r_member_social)
    const metaRes = await fetch(`https://api.linkedin.com/rest/socialMetadata/${encUrn}`, { headers });
    if (metaRes.ok) {
      const meta = await metaRes.json();
      const reactions = Object.values(meta.reactionSummaries || {}).reduce(
        (sum, r) => sum + (Number(r.count) || 0),
        0
      );
      const comments = Number(meta.commentSummary?.count || meta.commentSummary?.topLevelCount || 0);
      return { impressions: 0, likes: reactions, comments, shares: 0 };
    }

    if (metaRes.status === 403 && !linkedInScopeWarned) {
      linkedInScopeWarned = true;
      console.warn(
        '⚠️ LinkedIn metrics skipped (HTTP 403): LINKEDIN_ACCESS_TOKEN lacks Community Management API scopes (r_member_postAnalytics / r_member_social).'
      );
    }
    return null;
  } catch {
    return null;
  }
}

async function main() {
  const sinceIso = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
  const jobs = await supaFetch(
    `cloud_publish_queue?status=eq.published&published_at=gte.${encodeURIComponent(sinceIso)}&select=id,local_post_id,brand_id,hook_archetype,platform_results&limit=60`
  );

  if (!jobs || jobs.length === 0) {
    console.log('ℹ️ No published cloud jobs in the last 14 days to sync metrics for.');
    return;
  }

  console.log(`📊 Syncing social metrics for ${jobs.length} published job(s)...`);
  const rowsToInsert = [];

  for (const job of jobs) {
    const results = job.platform_results || {};

    if (results.fb?.postId) {
      const m = await fetchFacebookMetrics(results.fb.postId);
      if (m) {
        const score = m.likes + m.comments * 3 + m.shares * 5;
        rowsToInsert.push({
          queue_id: job.id,
          local_post_id: job.local_post_id,
          brand_id: job.brand_id || 'felix-ai',
          platform: 'fb',
          external_post_id: String(results.fb.postId),
          hook_archetype: job.hook_archetype || 'Standard',
          ...m,
          engagement_rate: score
        });
      }
    }

    if (results.ig?.postId) {
      const m = await fetchInstagramMetrics(results.ig.postId);
      if (m) {
        const score = m.likes + m.comments * 3;
        rowsToInsert.push({
          queue_id: job.id,
          local_post_id: job.local_post_id,
          brand_id: job.brand_id || 'felix-ai',
          platform: 'ig',
          external_post_id: String(results.ig.postId),
          hook_archetype: job.hook_archetype || 'Standard',
          ...m,
          engagement_rate: score
        });
      }
    }

    if (results.threads?.postId) {
      const m = await fetchThreadsMetrics(results.threads.postId);
      if (m) {
        const score = m.likes + m.comments * 3 + m.shares * 4;
        rowsToInsert.push({
          queue_id: job.id,
          local_post_id: job.local_post_id,
          brand_id: job.brand_id || 'felix-ai',
          platform: 'threads',
          external_post_id: String(results.threads.postId),
          hook_archetype: job.hook_archetype || 'Standard',
          ...m,
          engagement_rate: score
        });
      }
    }

    if (results.li?.postId) {
      const m = await fetchLinkedInMetrics(results.li.postId);
      if (m) {
        const score = m.likes + m.comments * 3 + m.shares * 5;
        rowsToInsert.push({
          queue_id: job.id,
          local_post_id: job.local_post_id,
          brand_id: job.brand_id || 'felix-ai',
          platform: 'li',
          external_post_id: String(results.li.postId),
          hook_archetype: job.hook_archetype || 'Standard',
          ...m,
          engagement_rate: score
        });
      }
    }
  }

  if (rowsToInsert.length > 0) {
    await supaFetch('cloud_post_metrics', {
      method: 'POST',
      body: JSON.stringify(rowsToInsert)
    });
    console.log(`✅ Inserted ${rowsToInsert.length} metric snapshots into cloud_post_metrics.`);
  } else {
    console.log('ℹ️ No new metric snapshots collected (missing tokens or no eligible post IDs).');
  }
}

main().catch((err) => {
  console.error('❌ sync-social-metrics failed:', err.message);
  process.exit(1);
});
