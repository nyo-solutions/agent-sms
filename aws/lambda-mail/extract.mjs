// Picks one-time codes and sign-in links out of a verification email. Pure, so it is
// easy to test. Same rules as the SMS reader (mcp/src/code.js), plus letter-and-digit
// codes such as "K7P-2QX" that email verifications often use.

const KEYWORDS = 'code|otp|pin|passcode|password|verification|verify|token|security|one[- ]time|קוד|סיסמ[הא]|código|codice|code de|kod|kode|codigo';
// A number right after a keyword: "Your code is 123 456", "קוד האימות: 123456".
const KEYWORD_DIGITS = new RegExp(`(?:${KEYWORDS})[^\\d]{0,40}?(\\d(?:[ -]?\\d){3,7})(?![\\d])`, 'iu');
// Letters and digits right after a keyword, with at least one digit: "code: K7P-2QX".
const KEYWORD_ALNUM = new RegExp(`(?:${KEYWORDS})[^A-Za-z0-9\\n]{0,40}?\\b([A-Z0-9]{3,5}-?[A-Z0-9]{2,5})\\b`, 'u');
const PREFIXED = /\b[A-Z]{1,3}-(\d{4,8})\b/;
// A code alone on the line after a keyword, letters only allowed: "enter the following code:\n\nTMWKBL".
const CODE_LINE = new RegExp(`(?:${KEYWORDS})[^\\n]{0,60}\\n(?:[ \\t]*\\n){0,3}[ \\t]*([A-Z0-9]{4,10}|[A-Z0-9]{3,5}-[A-Z0-9]{3,5})[ \\t]*(?:\\n|$)`, 'iu');
// The code first: "SPD6TJ is your verification code", "123456 est votre code".
const CODE_FIRST = /(?:^|[\s:])([A-Z0-9]{4,10}|\d{3}[ -]\d{3})\s+(?:is|est|es|ist|è|é)\s+(?:your|votre|tu|su|ihr|dein|il tuo|o seu)\b[^\n]{0,40}?(?:code|otp|pin|passcode|password|token|código|codice|kode|kod)/u;
const STANDALONE = /(?<![\d.,:/+$€£₪#-])(?<!\d[ -])\b\d{4,8}\b(?![\d.,:/%])/g;
const LINK_WORDS = /verif|confirm|activat|magic|log-?in|sign-?in|signin|auth|token|validat|one-?time|otp/i;

const digits = (s) => s.replace(/\D/g, '');

/** HTML to plain text, good enough for finding codes (block tags become line breaks). */
export function htmlToText(html) {
  return String(html || '')
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d|table|td)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

/** Codes found in the subject and body, most likely first (at most 3). */
export function extractCodes({ subject = '', text = '', html = '' }) {
  // Links never hold the code we want, but their digits can sit right after a word like "verification".
  const noLinks = (t) => String(t || '').replace(/<?\bhttps?:\/\/[^\s>]+>?/gi, ' ').replace(/\bwww\.[^\s>]+/gi, ' ');
  const body = noLinks(text || htmlToText(html));
  const subj = noLinks(subject);
  const found = [];
  const add = (c) => { if (c && !found.includes(c)) found.push(c); };
  // Strongest patterns first: the code alone on its line after a keyword, or the code written first.
  for (const part of [subj, body]) {
    const l = CODE_LINE.exec(part);
    if (l && l[1] === l[1].toUpperCase()) add(/^[\d-]+$/.test(l[1]) ? digits(l[1]) : l[1]);
    const f = CODE_FIRST.exec(part);
    if (f && /\d/.test(f[1])) add(/^\d[\d -]+$/.test(f[1]) ? digits(f[1]) : f[1]);
  }
  if (found.length) return found.slice(0, 3); // a strong match: skip the looser guesses (dates, ids)
  for (const part of [subj, body]) {
    const k = KEYWORD_DIGITS.exec(part);
    if (k) add(digits(k[1]));
    const a = KEYWORD_ALNUM.exec(part);
    if (a && /\d/.test(a[1]) && !/^\d+$/.test(a[1].replace('-', ''))) add(a[1]);
    const p = PREFIXED.exec(part);
    if (p) add(p[1]);
  }
  if (!found.length) {
    const all = [...new Set(`${subj}\n${body}`.match(STANDALONE) ?? [])];
    if (all.length === 1) add(all[0]);
  }
  return found.slice(0, 3);
}

/** https links that look like verification or sign-in links (at most 5). */
export function extractLinks({ text = '', html = '' }) {
  const out = [];
  const add = (url, label = '') => {
    let u;
    try { u = new URL(url.replace(/&amp;/g, '&')); } catch { return; }
    if (u.protocol !== 'https:') return;
    if (!LINK_WORDS.test(`${u.pathname}${u.search} ${label}`)) return;
    if (!out.includes(u.href)) out.push(u.href);
  };
  for (const m of String(html).matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) add(m[1], htmlToText(m[2]));
  for (const m of String(text).matchAll(/https:\/\/[^\s<>"')\]]+/g)) add(m[0]);
  return out.slice(0, 5);
}
