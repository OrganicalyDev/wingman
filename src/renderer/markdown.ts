// Answers can quote web pages, so their HTML is always sanitized.
import DOMPurify from 'dompurify';
import { marked } from 'marked';

// No images (they fetch remote URLs) and no `title` (Windows draws tooltips in a
// separate window, which screen capture can see).
const ALLOWED_TAGS = 'p br hr strong em del code pre ul ol li h1 h2 h3 h4 h5 h6 blockquote a table thead tbody tr th td';

export function renderMarkdown(source: string): string {
  return DOMPurify.sanitize(marked.parse(source, { async: false, gfm: true, breaks: true }), {
    ALLOWED_TAGS: ALLOWED_TAGS.split(' '),
    ALLOWED_ATTR: ['href'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });
}
