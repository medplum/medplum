import { fromMarkdown } from 'mdast-util-from-markdown';
import { defaultHandlers, toMarkdown } from 'mdast-util-to-markdown';
import assert from 'node:assert/strict';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { z } from 'zod/v4';
import config from './config.json' with { type: 'json' };
import { append, capturePatch, checkedPath, docPath, git, load, read, run, save } from './pilot.mts';

const text = z.string().min(1).max(1600);
const list = z.array(text).max(8);
const relativePath = text.transform((ref) => ref.replace(/^(?:\.\/)?repo\//, ''));
const citation = z.strictObject({ path: relativePath, line: z.number().int().min(1), note: text });
const cites = z.array(citation).max(8);
const schemas = {
  classify: z.strictObject({
    outcome: z.enum(['no-docs', 'already-covered', 'update-docs', 'needs-human']),
    summary: text,
    pages: z.array(relativePath).max(config.maxDraftFiles),
    evidence: cites,
    questions: list,
  }),
  draft: z.strictObject({ notes: z.string().max(1600), questions: list }),
  verify: z.strictObject({ findings: list, evidence: cites }),
};
const proposal = z.strictObject({ classification: schemas.classify, draft: schemas.draft });
type Draft = z.infer<typeof schemas.draft> & { tree: string; pages: string[] };
export function actionArgs(stage: 'draft' | 'verify'): string {
  const budget = stage === 'draft' && process.env.MODE === 'classify' ? 'classify' : stage;
  const tools = ['Read', 'Glob', 'Grep', 'Skill'];
  const allowed = ['Read', 'Glob', 'Grep', 'Skill(docs-follow-up)'];
  if (stage === 'draft' && process.env.MODE !== 'classify') {
    tools.push('Edit', 'Write');
    for (const path of ['content/docs', 'assets/fhir/resources']) {
      for (const tool of ['Edit', 'Write']) allowed.push(`${tool}(packages/docs/${path}/**)`);
    }
  }
  const schema = z.toJSONSchema(stage === 'draft' ? proposal : schemas.verify, { target: 'draft-7', io: 'input' });
  const options = {
    '--json-schema': JSON.stringify(schema),
    '--model': config.models[stage],
    '--effort': config.effort,
    '--max-turns': String(config.maxTurns[budget]),
    '--max-budget-usd': String(config.budgetUsd[budget]),
    '--tools': tools.join(','),
    '--allowedTools': allowed.join(','),
    '--permission-mode': 'dontAsk',
    '--setting-sources': 'project',
    '--settings': 'scripts/docs-automation/agent-settings.json',
  };
  return [...Object.entries(options).flat(), '--strict-mcp-config', '--no-session-persistence']
    .map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'")
    .join(' ');
}

function reportText(value: string): string {
  // Treat model-supplied HTML as text. Neutralize mentions in prose while preserving literal code.
  const markdown = fromMarkdown(value, { extensions: [{ disable: { null: ['htmlFlow', 'htmlText'] } }] });
  return toMarkdown(markdown, {
    bullet: '-',
    fences: true,
    handlers: {
      text(node, parent, state, info) {
        return defaultHandlers.text({ ...node, value: node.value.replaceAll('@', '@\u200b') }, parent, state, info);
      },
    },
  }).trimEnd();
}

function bullets(items: string[]): string {
  return items.map((item) => '- ' + item.replace(/\n(?=[^\n])/g, '\n  ')).join('\n');
}

function hasLine({ path, line }: z.infer<typeof citation>, revision?: string): boolean {
  if (!/^(packages|examples|scripts|charts|terraform|\.github)\//.test(path)) return false;
  const file = checkedPath(path);
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
  if (revision && !/^100\d{3} blob /.test(git('ls-tree', revision, '--', path))) return false;
  const lines = (revision ? git('show', `${revision}:${path}`) : read(file)).split(/\r\n|[\r\n]/);
  if (lines.at(-1) === '') lines.pop();
  return line <= lines.length;
}

function classify(value: unknown): z.infer<typeof schemas.classify> {
  const plan = schemas.classify.parse(value);
  const { base } = load<{ base: string }>('context.json');
  plan.evidence = plan.evidence.filter((entry) => hasLine(entry, base));
  assert((plan.outcome === 'needs-human') === !!plan.questions.length, 'An unresolved decision needs questions');
  assert(plan.outcome === 'needs-human' || plan.evidence.length, 'A conclusive decision needs evidence');
  const citesDocs = plan.evidence.some(({ path }) => path.startsWith('packages/docs/'));
  assert(plan.outcome !== 'already-covered' || citesDocs, 'Cite the existing docs');
  assert((plan.outcome === 'update-docs') === !!plan.pages.length, 'Invalid page plan');
  assert(new Set(plan.pages).size === plan.pages.length, 'Duplicate planned page');
  plan.pages.forEach(docPath);
  save('classification.json', plan);
  return plan;
}

export function capture(value?: unknown): void {
  const result = value === undefined ? undefined : proposal.parse(value);
  const plan = result ? classify(result.classification) : schemas.classify.parse(load('classification.json'));
  const drafting = process.env.MODE !== 'classify' && plan.outcome === 'update-docs';
  assert(!drafting || result, 'Missing draft response');
  const patch = capturePatch(drafting ? plan.pages : [], !drafting || !!result?.draft.questions.length);
  save('draft.json', { notes: '', questions: [], ...result?.draft, ...patch });
  append('GITHUB_OUTPUT', `tree=${patch.tree}`);
  if (patch.tree) append('GITHUB_OUTPUT', `args=${actionArgs('verify')}`);
}

export function review(verification?: unknown): void {
  const context = load<{ base: string; repository?: string }>('context.json');
  const repository = context.repository ?? process.env.GITHUB_REPOSITORY;
  const citations = new Map<string, string>();
  function cite(entries: z.infer<typeof cites>, edits: string[] = []): void {
    for (const { path, line, note } of entries) {
      let label = `\`${path}:${line}\``;
      if (edits.includes(path)) label = 'Draft line ' + label;
      else if (repository) label = `[${label}](https://github.com/${repository}/blob/${context.base}/${path}#L${line})`;
      if (!citations.has(label)) citations.set(label, `${label} ${reportText(note)}`);
    }
  }
  const plan = schemas.classify.parse(load('classification.json'));
  const questions = new Set(plan.questions);
  cite(plan.evidence);
  let { pages } = plan;
  let notes = '';
  const draft = load<Draft>('draft.json');
  const { tree } = draft;
  let headline = {
    'no-docs': 'No documentation update needed.',
    'already-covered': 'The docs already cover this change.',
    'needs-human': 'Documentation decision needed.',
    'update-docs': 'Documentation update recommended.',
  }[plan.outcome];
  if (process.env.MODE !== 'classify' && plan.outcome === 'update-docs') {
    notes = draft.notes;
    draft.questions.forEach((q) => questions.add(q));
    pages = draft.pages;
    if (tree) {
      const check = schemas.verify.parse(verification);
      check.evidence = check.evidence.filter((entry) => hasLine(entry));
      if (!check.evidence.length)
        questions.add('Check the draft against the implementation. The verifier cited no source.');
      save('verification.json', check);
      check.findings.forEach((q) => questions.add(q));
      cite(check.evidence, pages);
    }
    headline = pages.length ? `Drafted ${pages.length} ${pages.length === 1 ? 'page' : 'pages'}.` : 'No pages drafted.';
    if (questions.size) headline += ` ${questions.size} ${questions.size === 1 ? 'item needs' : 'items need'} review.`;
  }
  const lines = [`**${headline}**`];
  if (questions.size) {
    lines.push('### Needs attention');
    if (tree) lines.push('Address these items before merging.');
    lines.push(bullets(Array.from(questions, reportText)));
  }
  if (!questions.has(plan.summary)) lines.push('### Summary', reportText(plan.summary));
  if (pages.length) lines.push(tree ? '### Pages drafted' : '### Planned pages', bullets(pages.map((p) => `\`${p}\``)));
  if (notes) lines.push('### Reviewer notes', reportText(notes));
  if (citations.size)
    lines.push('<details><summary>Evidence</summary>', bullets([...citations.values()]), '</details>');
  const report = lines.join('\n\n') + '\n';
  writeFileSync(run + '/review.md', report);
  append('GITHUB_STEP_SUMMARY', '\n' + report);
  append('GITHUB_OUTPUT', `tree=${tree}\nneeds_input=${questions.size > 0}`);
}

if (import.meta.main) {
  const commands = {
    prepare: () => {
      if (!existsSync(run + '/classification.json')) append('GITHUB_OUTPUT', `args=${actionArgs('draft')}`);
    },
    capture,
    report: review,
  };
  const command = process.argv[2] as keyof typeof commands;
  assert(Object.hasOwn(commands, command), 'Unknown analysis command');
  commands[command](process.env.RESULT ? JSON.parse(process.env.RESULT) : undefined);
}
