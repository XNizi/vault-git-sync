/** Canonical form of a vault path: Unicode NFC, forward slashes, no leading "./" or "/". */
export function normalizePath(path: string): string {
  let p = path.normalize("NFC").replace(/\\/g, "/");
  while (p.startsWith("./")) p = p.slice(2);
  while (p.startsWith("/")) p = p.slice(1);
  return p;
}

/** Encode every segment of a URL path. Never assumes a segment is pre-encoded. */
export function encodePathSegments(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

export function splitExt(path: string): { stem: string; ext: string } {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  if (dot > slash + 1) return { stem: path.slice(0, dot), ext: path.slice(dot) };
  return { stem: path, ext: "" };
}

/** Lower-cased NFC key used to detect paths that collide on case-insensitive file systems. */
export function foldKey(path: string): string {
  return normalizePath(path).toLowerCase();
}
