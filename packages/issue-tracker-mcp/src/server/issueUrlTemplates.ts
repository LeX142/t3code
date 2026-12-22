/**
 * Issue addresses a server describes in `issues_probe`, such as `https://tracker.example/t/{key}`.
 * The server is not trusted with a pattern language: templates are matched segment by segment,
 * in time linear in the URL, and one that could claim a whole origin is refused.
 */

export const MAX_ISSUE_URL_TEMPLATES = 8;
const MAX_TEMPLATE_LENGTH = 256;
const MAX_TEMPLATE_SEGMENTS = 12;
const MAX_KEY_LENGTH = 128;

type Segment =
  | { readonly kind: "literal"; readonly text: string }
  | { readonly kind: "key" }
  | { readonly kind: "scope" };

export interface IssueUrlTemplate {
  readonly origin: string;
  readonly segments: ReadonlyArray<Segment>;
}

const isLoopback = (hostname: string) =>
  hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/u.test(hostname);

/** Https, or http on this machine, with no credentials in it. */
export function isSafeUrl(url: URL): boolean {
  return (
    url.username === "" &&
    url.password === "" &&
    (url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url.hostname)))
  );
}

/** The template, or null when it is not one this module is willing to match. */
export function compileIssueUrlTemplate(text: string): IssueUrlTemplate | null {
  if (text.length === 0 || text.length > MAX_TEMPLATE_LENGTH) return null;
  const authorityEnd = text.indexOf("/", text.indexOf("://") + 3);
  if (text.indexOf("://") < 0 || authorityEnd < 0) return null;
  const origin = URL.parse(text.slice(0, authorityEnd));
  if (origin === null || !isSafeUrl(origin) || origin.pathname !== "/") return null;
  if (origin.search !== "" || origin.hash !== "") return null;
  const path = text.slice(authorityEnd + 1);
  if (/[?#\\%\s]/u.test(path)) return null;
  const parts = path.split("/");
  if (parts.at(-1) === "") parts.pop();
  if (parts.length === 0 || parts.length > MAX_TEMPLATE_SEGMENTS) return null;
  const segments: Segment[] = [];
  for (const part of parts) {
    if (part === "{key}") segments.push({ kind: "key" });
    else if (part === "{scope}") segments.push({ kind: "scope" });
    else if (part === "" || part === "." || part === ".." || /[{}]/u.test(part)) return null;
    else segments.push({ kind: "literal", text: part });
  }
  const keys = segments.filter((segment) => segment.kind === "key").length;
  const scopes = segments.filter((segment) => segment.kind === "scope").length;
  // A literal before the key keeps a template from claiming every page of the origin.
  const firstKey = segments.findIndex((segment) => segment.kind === "key");
  if (keys !== 1 || scopes > 1) return null;
  if (!segments.slice(0, firstKey).some((segment) => segment.kind === "literal")) return null;
  return { origin: origin.origin, segments };
}

/** The templates a probe offered that can be used, at most `MAX_ISSUE_URL_TEMPLATES`. */
export function compileIssueUrlTemplates(
  texts: ReadonlyArray<string> | null | undefined,
): ReadonlyArray<IssueUrlTemplate> {
  return (texts ?? [])
    .slice(0, MAX_ISSUE_URL_TEMPLATES)
    .flatMap((text) => compileIssueUrlTemplate(text) ?? []);
}

function decodeSegment(segment: string): string | null {
  try {
    const decoded = decodeURIComponent(segment);
    return decoded.length === 0 || decoded.length > MAX_KEY_LENGTH || /[\s/\\]/u.test(decoded)
      ? null
      : decoded;
  } catch {
    return null;
  }
}

export interface MatchedIssueUrl {
  /** The authority the link names, port included: what separates one site from another. */
  readonly workspace: string;
  readonly scope: string | null;
  readonly key: string;
}

const literals = (template: IssueUrlTemplate) =>
  template.segments.filter((segment) => segment.kind === "literal").length;

/**
 * What the template that fits the link best says about it, or null for any other URL. The one with
 * the most fixed segments wins, so `/tasks/archived/{key}` reads its own links beside
 * `/tasks/{key}`; the server's order decides between equals.
 */
export function matchIssueUrl(
  templates: ReadonlyArray<IssueUrlTemplate>,
  url: URL,
): MatchedIssueUrl | null {
  if (!isSafeUrl(url)) return null;
  const parts = url.pathname.split("/").slice(1);
  if (parts.at(-1) === "") parts.pop();
  let best: { readonly match: MatchedIssueUrl; readonly literals: number } | null = null;
  for (const template of templates) {
    if (best !== null && literals(template) <= best.literals) continue;
    if (template.origin !== url.origin || parts.length < template.segments.length) continue;
    let key: string | null = null;
    let scope: string | null = null;
    const fits = template.segments.every((segment, index) => {
      const part = parts[index]!;
      if (segment.kind === "literal") return part === segment.text;
      const value = decodeSegment(part);
      if (value === null) return false;
      if (segment.kind === "key") key = value;
      else scope = value;
      return true;
    });
    if (fits && key !== null) {
      best = {
        match: { workspace: url.host.toLowerCase(), scope, key },
        literals: literals(template),
      };
    }
  }
  return best?.match ?? null;
}
