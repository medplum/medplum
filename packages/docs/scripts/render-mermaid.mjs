// Prerenders every Mermaid diagram in content/ to assets/mermaid/<sha256>-{light,dark}.svg.
// layouts/_markup/render-codeblock-mermaid.html looks up the SVGs by the same key, so the two must agree on how the
// diagram source is normalized: trim only space, \n, \t and \r from both ends, as Hugo's `trim .Inner " \n\t\r"` does.

import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import MarkdownIt from 'markdown-it';
import mermaid from 'mermaid';

const root = join(import.meta.dirname, '..');
const contentDir = join(root, 'content');
const outDir = join(root, 'assets', 'mermaid');
const themes = { light: 'default', dark: 'dark' };

const start = performance.now();
const md = new MarkdownIt({ html: true });
const problems = [];
const rendered = new Set();
let files = 0;
let blocks = 0;

mkdirSync(outDir, { recursive: true });

for (const entry of readdirSync(contentDir, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith('.md')) {
    continue;
  }
  const path = join(entry.parentPath, entry.name);
  const fences = md.parse(readFileSync(path, 'utf8'), {}).filter((token) => token.type === 'fence' && token.info.trim().split(/\s+/)[0] === 'mermaid');
  if (fences.length === 0) {
    continue;
  }
  files++;
  for (const fence of fences) {
    blocks++;
    const source = fence.content.replace(/^[ \n\t\r]+|[ \n\t\r]+$/g, '');
    const key = createHash('sha256').update(source).digest('hex');
    if (rendered.has(key)) {
      continue;
    }
    rendered.add(key);
    const where = `${relative(root, path)}:${fence.map[0] + 1}`;
    const svgs = {};
    for (const [suffix, theme] of Object.entries(themes)) {
      try {
        mermaid.initialize({ startOnLoad: false, theme });
        const { svg, warnings } = await mermaid.render('m' + key.slice(0, 12), source);
        for (const warning of warnings) {
          problems.push(`${where} [${theme}] warning ${warning.code}: ${warning.message}`);
        }
        svgs[suffix] = svg;
        writeFileSync(join(outDir, `${key}-${suffix}.svg`), svg);
      } catch (err) {
        const position = err.line ? ` at diagram line ${err.line}, column ${err.column}` : '';
        problems.push(`${where} [${theme}] error ${err.code ?? err.name}${position}: ${err.message}`);
      }
    }
    if (svgs.light && svgs.light === svgs.dark) {
      problems.push(`${where} light and dark renders are identical; remove the diagram's theme override (%%{init}%% or frontmatter)`);
    }
  }
}

// Delete stale SVGs after writing, so a running `hugo server` never sees the current ones missing
for (const file of readdirSync(outDir)) {
  if (!rendered.has(file.replace(/-(light|dark)\.svg$/, ''))) {
    rmSync(join(outDir, file));
  }
}

for (const problem of problems) {
  console.error(problem);
}
const elapsed = Math.round(performance.now() - start);
console.log(`mermaid: ${files} files, ${blocks} blocks, ${rendered.size} unique diagrams, ${elapsed} ms`);
if (problems.length > 0) {
  console.error(`mermaid: ${problems.length} problem(s)`);
  process.exit(1);
}
