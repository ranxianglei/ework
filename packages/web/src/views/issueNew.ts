import { THEME_CSS, escapeHtml, escapeAttr } from "../render/layout";
import { BUILD_ID } from "../build";
import type { CachedModel } from "../store";

export function buildIssueNew(owner: string, repo: string, writesEnabled: boolean, models: CachedModel[] = [], currentModel = ""): string {
  const listHref = `/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`;
  const action = `/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`;
  const modelSelect = models.length > 0
    ? `<select name="model" class="new-model">
  <option value="">默认模型（项目/全局设置）</option>
  ${models.map((m) => `<option value="${escapeAttr(m.id)}" ${m.id === currentModel ? "selected" : ""}>${escapeHtml(m.label)}</option>`).join("")}
</select>`
    : "";
  const body = writesEnabled
    ? `<form class="new-form" method="POST" action="${escapeAttr(action)}" data-owner="${escapeAttr(owner)}" data-repo="${escapeAttr(repo)}">
  <input type="text" name="title" id="newTitle" placeholder="标题（必填）" required maxlength="255" class="new-title">
  <textarea name="body" id="newBody" rows="14" placeholder="正文（支持 Markdown）…"></textarea>
  ${modelSelect}
  <select name="runtime" class="new-model">
  <option value="">默认运行时（daemon 设置）</option>
  <option value="opencode">opencode</option>
  <option value="opencode2">opencode2</option>
  <option value="pi">pi</option>
</select>
  <div class="new-actions"><label class="new-upload" title="上传图片/附件">📎<input type="file" id="newFile" multiple></label><span id="newUpStatus" class="new-upstatus"></span><a class="new-cancel" href="${escapeAttr(listHref)}">取消</a><button type="submit" id="newSubmit">创建工单</button></div>
</form>`
    : `<div class="composer-ro">只读模式：创建工单未启用（WORK_WRITES_ENABLED=false）</div>`;
  return `<!doctype html>
<html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<title>新建工单 · ${escapeHtml(owner)}/${escapeHtml(repo)}</title>
<style>${THEME_CSS}
.new-wrap{max-width:900px;margin:0 auto;padding:.6rem 1rem}
.new-form{display:flex;flex-direction:column;gap:.6rem}
.new-title{width:100%;background:var(--bg-elev);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:.55rem .7rem;font:600 16px system-ui,sans-serif}
.new-form textarea{width:100%;resize:vertical;min-height:14em;background:var(--bg-elev);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:.6rem .7rem;font:14px/1.55 -apple-system,"PingFang SC",sans-serif}
.new-model{width:100%;background:var(--bg-elev);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:.5rem .7rem;font:13px system-ui,sans-serif}
.new-actions{display:flex;gap:.6rem;justify-content:flex-end;align-items:center}
.new-cancel{font-size:13px;color:var(--text-muted)}
.new-form button{background:var(--green);color:#fff;border:none;border-radius:8px;padding:.55rem 1.2rem;font:600 13px system-ui,sans-serif;cursor:pointer}
.new-upload{background:var(--bg-muted);color:var(--text-muted);border:1px solid var(--border);border-radius:8px;padding:.4rem .6rem;font-size:18px;line-height:1;cursor:pointer;position:relative;overflow:hidden}
.new-upload input{position:absolute;inset:0;opacity:0;cursor:pointer}
.new-upstatus{font-size:12px;color:var(--text-muted);margin-right:auto}
</style></head><body>
<header class="topbar">
  <a href="/" style="color:var(--header-text)">🏠</a>
  <span style="opacity:.5">/</span>
  <a href="${escapeAttr(listHref)}" style="color:var(--header-text)">${escapeHtml(owner)}<span style="opacity:.55">/</span>${escapeHtml(repo)}</a>
  <span class="num">新建工单</span>
</header>
<main class="new-wrap">${body}</main>
${writesEnabled ? `<script src="/static/new-issue.js?v=${BUILD_ID}" defer></script>` : ""}
</body></html>`;
}
