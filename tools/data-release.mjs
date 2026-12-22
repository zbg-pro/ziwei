// 数据集 Release 的公用逻辑：更新脚本和 server 都用这一份，避免格式判断跑偏
export const REPO = 'Renhuai123/ziwei-doushu';
export const FALLBACK_TAG = 'v4.0-13d'; // 本程序能读的格式：year-YYYY.jsonl.zst + files[]

// 上游 2026-12 又发了 final-edition：60 个甲子分片、清单字段是 shards[]，不是这套格式
export function compatible(m) {
  return !!m && Array.isArray(m.files) && m.files.length > 0 && m.files.every((f) => Number.isInteger(f.year) && f.sha256);
}

export async function fetchManifest(tag) {
  const res = await fetch(`https://github.com/${REPO}/releases/download/${tag}/MANIFEST.json`, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function why(e) {
  return `${e?.message || e}${e?.cause?.code ? ` (${e.cause.code})` : ''}`;
}

// 最新 release 只有格式兼容才采用；连不上（墙/断网）就退回内置版本号
export async function latestCompatible() {
  let lastErr = null;
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'ziwei-local' },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      if (!j.tag_name) break;
      const m = await fetchManifest(j.tag_name);
      if (compatible(m)) return { tag: j.tag_name, manifest: m, incompatibleTag: null, error: null };
      return { tag: FALLBACK_TAG, manifest: null, incompatibleTag: j.tag_name, error: null };
    } catch (e) {
      lastErr = why(e);
      if (i === 0) await new Promise((r) => setTimeout(r, 800));
    }
  }
  // 网络不通：退回内置版本，并把原因带出去（页面要能区分"没更新"和"没连上"）
  return { tag: FALLBACK_TAG, manifest: null, incompatibleTag: null, error: lastErr || 'unknown' };
}