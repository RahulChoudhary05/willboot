/*
 * Package names, file names and import texts come from untrusted packages. Everything that is printed goes through
 * here first, so that they can't move the cursor, hide text, or give orders to a CI system.
 */

// C0 and C1 controls, line separators, direction overrides, zero-width characters, tags
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|[\u{e0000}-\u{e007f}]/gu;
const LONGEST = 300;

/** For the terminal and CI logs. GitHub reads lines that start with "::" or "##[" as commands. */
export function clean(text: string): string {
  const t = text.replace(HIDDEN, '?').replaceAll('::', ': :').replaceAll('##[', '## [');
  return t.length > LONGEST ? `${t.slice(0, LONGEST)}...` : t;
}

/** JSON keeps the exact text, but hidden characters are written as \u escapes. */
export function cleanJson(json: string): string {
  return json.replace(HIDDEN, (c) => (c === '\n' ? c : [...Array(c.length).keys()].map((i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`).join('')));
}

/** For Markdown: shown as inline code, so links, HTML and mentions stay plain text. */
export function code(text: string): string {
  return `\`${clean(text).replaceAll('`', "'").replaceAll('|', '/')}\``;
}

/** Plain Markdown text without any markup. */
export function plain(text: string): string {
  return clean(text).replace(/[\\`*_{}[\]<>()#+!|@~]/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function annotationText(text: string): string {
  return clean(text).replaceAll('%', '%25');
}

export function annotationProperty(text: string): string {
  return annotationText(text).replaceAll(':', '%3A').replaceAll(',', '%2C');
}
