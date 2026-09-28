import { del, list, put } from '@vercel/blob';

// QR 다운로드용 파일은 공개 주소로 저장되므로 일정 기간이 지나면 자동 삭제한다.
const SHARE_PREFIX = 'fourcut/share/';
const RETENTION_DAYS = 7;
const MAX_PHOTO_BYTES = 3_000_000;
const MAX_VIDEO_PART_BYTES = 3_500_000;
const MAX_VIDEO_PARTS = 40;
const requests = new Map();

function rateLimited(req) {
  const key = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0];
  const now = Date.now();
  const recent = (requests.get(key) || []).filter(time => now - time < 60_000);
  recent.push(now);
  requests.set(key, recent);
  return recent.length > 60;
}

function validId(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String(value || ''));
}

function fileRule(name) {
  if (/^(strip|photo-[1-4])\.jpg$/.test(name)) return { contentType: 'image/jpeg', maxBytes: MAX_PHOTO_BYTES };
  const video = name.match(/^video-(\d{3})\.(mp4|webm)$/);
  if (video && Number(video[1]) < MAX_VIDEO_PARTS) return { contentType: `video/${video[2]}`, maxBytes: MAX_VIDEO_PART_BYTES };
  return null;
}

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) { reject(new Error('업로드 파일이 너무 큽니다.')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function listAll(prefix) {
  const blobs = [];
  let cursor;
  do {
    const page = await list({ prefix, limit: 1000, cursor });
    blobs.push(...page.blobs);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return blobs;
}

async function removeExpiredShares() {
  const cutoff = Date.now() - RETENTION_DAYS * 86_400_000;
  const expired = (await listAll(SHARE_PREFIX)).filter(blob => new Date(blob.uploadedAt).getTime() < cutoff);
  for (let index = 0; index < expired.length; index += 100) {
    await del(expired.slice(index, index + 100).map(blob => blob.url));
  }
}

async function readShare(id) {
  const blobs = await listAll(`${SHARE_PREFIX}${id}/`);
  const files = blobs.map(blob => ({ name: blob.pathname.slice(SHARE_PREFIX.length + id.length + 1), url: blob.url, size: blob.size, uploadedAt: blob.uploadedAt }));
  const strip = files.find(file => file.name === 'strip.jpg');
  if (!strip) return null;
  const createdAt = new Date(strip.uploadedAt);
  const expiresAt = new Date(createdAt.getTime() + RETENTION_DAYS * 86_400_000);
  if (expiresAt.getTime() < Date.now()) return null;
  const photos = files.filter(file => /^photo-[1-4]\.jpg$/.test(file.name)).sort((a, b) => a.name.localeCompare(b.name));
  const videoParts = files.filter(file => /^video-\d{3}\./.test(file.name)).sort((a, b) => a.name.localeCompare(b.name));
  return {
    id,
    createdAt: createdAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
    strip: { url: strip.url, size: strip.size },
    photos: photos.map(file => ({ url: file.url, size: file.size })),
    video: videoParts.length ? {
      type: videoParts[0].name.endsWith('.mp4') ? 'video/mp4' : 'video/webm',
      size: videoParts.reduce((sum, file) => sum + file.size, 0),
      parts: videoParts.map(file => file.url)
    } : null
  };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  const id = String(req.query?.id || '');
  if (!validId(id)) return res.status(400).json({ error: '올바르지 않은 다운로드 주소입니다.' });

  try {
    if (req.method === 'GET') {
      const share = await readShare(id);
      if (!share) return res.status(404).json({ error: '사진을 찾을 수 없거나 보관 기간이 지났습니다.' });
      return res.status(200).json(share);
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'GET 또는 POST 요청만 허용됩니다.' });
    if (rateLimited(req)) return res.status(429).json({ error: '업로드 요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' });

    const name = String(req.query?.name || '');
    const rule = fileRule(name);
    if (!rule) return res.status(400).json({ error: '허용되지 않은 파일입니다.' });
    const body = await readRawBody(req, rule.maxBytes);
    if (!body.length) return res.status(400).json({ error: '업로드할 파일이 비어 있습니다.' });

    const blob = await put(`${SHARE_PREFIX}${id}/${name}`, body, {
      access: 'public',
      contentType: rule.contentType,
      addRandomSuffix: false,
      allowOverwrite: true,
      cacheControlMaxAge: 86_400
    });
    // 새 공유가 시작될 때마다 보관 기간이 지난 파일을 정리한다.
    if (name === 'strip.jpg') {
      try { await removeExpiredShares(); }
      catch (error) { console.error('[Fourcut share cleanup]', error.message); }
    }
    return res.status(200).json({ ok: true, url: blob.url });
  } catch (error) {
    console.error('[Fourcut share]', error.message);
    return res.status(500).json({ error: error.message || '파일을 저장하지 못했습니다.' });
  }
}
