/**
 * Minimal, dependency-free path matching for policy path classes.
 *
 * Supported: `**` (any number of path segments, including none), `*` (anything
 * inside one segment), and literal text. Paths are repo-relative, with `/`
 * separators. Anything else is refused rather than guessed at.
 */

export function normalizeRepoPath(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '');
  if (normalized.length === 0) throw new Error('Empty path');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`Path must be repo-relative: ${path}`);
  }
  if (normalized.split('/').includes('..')) {
    throw new Error(`Path must not leave the repo: ${path}`);
  }
  return normalized;
}

export function globToRegExp(pattern: string): RegExp {
  if (/[?[\]{}!]/.test(pattern)) {
    throw new Error(`Unsupported glob syntax in "${pattern}": only * and ** are allowed`);
  }
  const normalized = normalizeRepoPath(pattern);
  let source = '';
  const segments = normalized.split('/');
  segments.forEach((segment, index) => {
    const last = index === segments.length - 1;
    if (segment === '**') {
      source += last ? '.*' : '(?:[^/]+/)*';
      return;
    }
    if (segment.includes('**')) {
      throw new Error(`"**" must be a whole path segment in "${pattern}"`);
    }
    source += segment.split('*').map(escapeRegExp).join('[^/]*');
    if (!last) source += '/';
  });
  return new RegExp(`^${source}$`);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function matchesAny(path: string, patterns: readonly RegExp[]): boolean {
  const normalized = normalizeRepoPath(path);
  return patterns.some((re) => re.test(normalized));
}
