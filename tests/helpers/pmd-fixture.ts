/** A minimal valid Portable Markdown file whose body is `body`. */
export function pmdText(body: string): string {
  return `%PMD-0.1\n%PMD:meta\ntitle: T\n%PMD:body\n${body}\n%PMD:end\n`;
}
