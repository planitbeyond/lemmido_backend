// The look shared by every email the API sends: the same frame, colours and pieces as
// the Cognito emails (deploy/cognito-emails/index.mjs), so all Lemmido mail matches.
// Inline styles and tables only, which is what email clients render reliably.

const BRAND = "#872e7c";
const INK = "#2b2f44";
const BODY = "#555a66";
const MUTED = "#7b7f8a";
const SOFT = "#f3e4f1";

export function escapeHtml(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// `html` is already escaped
export function paragraph(html: string) {
  return `<p style="margin:0 0 16px;color:${BODY};font-size:15px;line-height:1.6">${html}</p>`;
}

export function button(href: string, label: string) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 24px"><tr><td style="border-radius:8px;background:${BRAND}">
<a href="${escapeHtml(href)}" style="display:inline-block;padding:12px 24px;color:#ffffff;font-size:15px;font-weight:600;text-decoration:none">${escapeHtml(label)}</a>
</td></tr></table>`;
}

export type DetailValue = string | { text: string; url: string };

// Label/value rows on a soft panel, e.g. a booking's service, time and places
export function detailsTable(rows: [label: string, value: DetailValue][]) {
  const body = rows
    .map(([label, value]) => {
      const content =
        typeof value === "string"
          ? escapeHtml(value)
          : `<a href="${escapeHtml(value.url)}" style="color:${BRAND};text-decoration:underline">${escapeHtml(value.text)}</a>`;
      return `<tr><td style="padding:6px 16px 6px 0;color:${MUTED};font-size:14px;vertical-align:top;white-space:nowrap">${escapeHtml(label)}</td><td style="padding:6px 0;color:${INK};font-size:15px;font-weight:600;vertical-align:top">${content}</td></tr>`;
    })
    .join("\n");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px;border-radius:10px;background:${SOFT}"><tr><td style="padding:14px 20px">
<table role="presentation" cellpadding="0" cellspacing="0">
${body}
</table>
</td></tr></table>`;
}

// The frame: wordmark, white card with the title, footer. `preheader` is the line
// inboxes show next to the subject; `footer` is plain text.
export function layout({
  site,
  preheader,
  title,
  content,
  footer,
}: {
  site: string;
  preheader: string;
  title: string;
  content: string;
  footer: string;
}) {
  const siteUrl = site.replace(/\/+$/, "");
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:0;background:#f6f6f8">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f6f8"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;font-family:Inter,Arial,Helvetica,sans-serif">
<tr><td style="padding:0 4px 16px">
<span style="color:${BRAND};font-size:24px;font-weight:800;letter-spacing:-.02em">Lemmido</span>
<span style="color:${MUTED};font-size:13px">&nbsp;·&nbsp;Your friend in your hometown</span>
</td></tr>
<tr><td style="padding:32px;border-radius:14px;background:#ffffff;border-top:4px solid ${BRAND}">
<h1 style="margin:0 0 20px;color:${INK};font-size:22px;line-height:1.3">${escapeHtml(title)}</h1>
${content}
</td></tr>
<tr><td style="padding:20px 4px 0;color:${MUTED};font-size:12px;line-height:1.6">
${escapeHtml(footer)}<br>
Lemmido · Thiruvalla, Kerala · <a href="${escapeHtml(siteUrl)}" style="color:${MUTED}">${escapeHtml(siteUrl.replace(/^https?:\/\//, ""))}</a>
</td></tr>
</table>
</td></tr></table>
</body></html>`;
}
