import fs from 'fs';
import path from 'path';

/** Relative links in README.md, CHANGELOG.md, CONTRIBUTING.md, LICENSE.md, client/README.md and docs/*.md must point at files that exist. */

const ROOT = path.resolve(__dirname, '../../..');

describe('relative links in the docs', () => {
  const files = [
    path.join(ROOT, 'README.md'),
    path.join(ROOT, 'CHANGELOG.md'),
    path.join(ROOT, 'CONTRIBUTING.md'),
    path.join(ROOT, 'LICENSE.md'),
    path.join(ROOT, 'client/README.md'),
    ...fs.readdirSync(path.join(ROOT, 'docs')).filter((f) => f.endsWith('.md')).map((f) => path.join(ROOT, 'docs', f)),
  ].filter((f) => fs.existsSync(f));

  it.each(files.map((f) => [path.relative(ROOT, f), f]))('%s has no broken relative links', (_name, file) => {
    const text = fs.readFileSync(file, 'utf8').replace(/```[\s\S]*?```/g, '');
    const broken: string[] = [];
    for (const m of text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
      const target = m[1];
      if (/^(https?:|mailto:|#)/.test(target)) continue;
      const p = path.resolve(path.dirname(file), decodeURIComponent(target.split('#')[0]));
      if (!fs.existsSync(p)) broken.push(target);
    }
    expect(broken).toEqual([]);
  });
});
