import type { CreatedMarkdown } from './markdown.js';

// メール本文は環境変数として送信アクションに渡される。Linux では 1 変数の上限が 128KiB で、
// 超えると "Argument list too long" で失敗するため、テンプレート分の余裕を残して制限する
const MAX_EPISODES_BYTES = 100 * 1024;

export function buildEpisodeListHtml(markdowns: CreatedMarkdown[]): string {
  const items: string[] = [];
  let bytes = 0;

  for (const markdown of markdowns) {
    const url = `https://github.com/${process.env.GITHUB_REPOSITORY}/blob/main/${encodeURI(markdown.relativePath)}`;
    const item = `<div style="margin-bottom:24px;padding:16px;border:1px solid #e0e0e0;border-radius:8px;background:#fafafa;">
  <h4 style="margin:0 0 8px 0;"><a href="${url}" style="color:#1a73e8;text-decoration:none;">${markdown.title}</a></h4>
  <p style="margin:0;color:#333;font-size:14px;line-height:1.6;">${markdown.summary400}</p>
</div>`;

    bytes += Buffer.byteLength(item) + 1;
    if (bytes > MAX_EPISODES_BYTES) {
      items.push(`<p style="margin:0;font-size:14px;">ほか ${markdowns.length - items.length} 件は、下のリンクから確認できます。</p>`);
      break;
    }
    items.push(item);
  }

  return items.join('\n');
}
