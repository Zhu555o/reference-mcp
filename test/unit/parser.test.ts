import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  cleanMarkdownBody,
  estimateTokens,
  extractDynamicAliases,
  normalizeTag,
  parseMarkdownDoc,
  parseReadmeCatalog,
  segmentForFts,
  tokenizeCardForFts,
  tokenizeDocCards,
} from '../../src/parser/index.js';
import type { CatalogEntry } from '../../src/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REFERENCE_ROOT = path.resolve(__dirname, '../../../reference');
const HAS_LIVE_CORPUS = fs.existsSync(path.join(REFERENCE_ROOT, 'README.md'));

describe('readmeCatalog', () => {
  it('normalizes dirty tags cleanly', () => {
    expect(normalizeTag('swift')).toBe('Swift');
    expect(normalizeTag('  JS  ')).toBe('JavaScript');
    expect(normalizeTag('js')).toBe('JavaScript');
    expect(normalizeTag('#C')).toBe('C#');
    expect(normalizeTag('  Python ')).toBe('Python');
    expect(normalizeTag('解压缩')).toBe('解压缩');
    expect(normalizeTag('   ')).toBe('');
  });

  it('extracts dynamic aliases from display titles and slugs', () => {
    const svnAliases = extractDynamicAliases('Subversion (SVN)', 'subversion');
    expect(svnAliases).toContain('svn');
    expect(svnAliases).toContain('subversion');

    const twitterAliases = extractDynamicAliases('Twitter(X)', 'twitter');
    expect(twitterAliases).toContain('x');
    expect(twitterAliases).toContain('twitter');

    const adbAliases = extractDynamicAliases('ADB, Android Debug Bridge', 'adb');
    expect(adbAliases).toContain('adb');
    expect(adbAliases).toContain('android debug bridge');

    const regexAliases = extractDynamicAliases('RegEx 正则表达式', 'regex');
    expect(regexAliases).toContain('regex');
    expect(regexAliases).toContain('正则表达式');

    const composeAliases = extractDynamicAliases('Docker Compose', 'docker-compose');
    expect(composeAliases).toContain('dockercompose');
    expect(composeAliases).toContain('docker compose');

    const suffixAliases = extractDynamicAliases('VSCode 备忘清单', 'vscode');
    expect(suffixAliases).toContain('vscode');
    expect(suffixAliases).not.toContain('vscode 备忘清单');

    const shortcutSuffix = extractDynamicAliases('Vim 键盘快捷键', 'vim');
    expect(shortcutSuffix).toContain('vim');

    const dotSlug = extractDynamicAliases('package.json', 'package.json');
    expect(dotSlug).toContain('package.json');
    expect(dotSlug).toContain('packagejson');
  });

  it('parses README catalog dynamically, deduplicates WIP slugs, ignores meta sections, and normalizes tags', () => {
    const sampleReadme = [
      'Quick Reference',
      '===',
      '',
      '<!--rehype:ignore:start-->',
      '[Ignored](./docs/ignored-doc.md)',
      '<!--rehype:ignore:end-->',
      '',
      '## 赞助支持',
      '[SponsorDoc](./docs/sponsor-doc.md)',
      '',
      '## 正在建设中...',
      '坑已挖，需要您的参与完善和[贡献](./docs/quickreference.md)！',
      '[Lua](./docs/lua.md)<!--rehype:style=background:rgb(3 3 128);&class=contributing&data-info=👆待完善-->',
      '[Flask](./docs/flask.md)<!--rehype:class=contributing tag&data-lang=Python-->',
      '',
      '## 编程',
      '[Lua](./docs/lua.md)<!--rehype:style=background:rgb(3 3 128);-->',
      '[SwiftUI](./docs/swiftui.md)<!--rehype:class=tag&data-lang=swift-->',
      '',
      '## 前端',
      '[ES 6](./docs/es6.md)<!--rehype:class=tag&data-lang=JS-->',
      '',
      '## Nodejs',
      '[package.json](./docs/package.json.md)<!--rehype:style=background:rgb(132 132 132);-->',
      '',
      '## 命令',
      '[.NET CLI](./docs/dotnet-cli.md)<!--rehype:class=tag&data-lang=#C-->',
      '[MultiLang](./docs/multi.md)<!--rehype:class=tag&data-lang=js,swift-->',
      '',
      '## Python',
      '[Flask](./docs/flask.md)<!--rehype:class=contributing tag&data-lang=Python-->',
      '',
      '## 感谢所有贡献者',
      '请参阅 [Quick Reference](./docs/quickreference.md) 了解如何开始。',
    ].join('\r\n');

    const { entries, warnings } = parseReadmeCatalog(sampleReadme);
    expect(warnings).toEqual([]);
    expect(entries.has('ignored-doc')).toBe(false);
    expect(entries.has('sponsor-doc')).toBe(false);
    expect(entries.has('quickreference')).toBe(false);

    // Lua appears in both 正在建设中 (contributing) and 编程 (without contributing) -> keeps isWip = true and category = 编程
    const lua = entries.get('lua');
    expect(lua).toBeDefined();
    expect(lua!.isWip).toBe(true);
    expect(lua!.categories).toEqual(['编程']);
    expect(lua!.primaryCategory).toBe('编程');
    expect(lua!.dataInfo).toBe('👆待完善');

    // Dirty tags normalized
    expect(entries.get('swiftui')?.tags).toEqual(['Swift']);
    expect(entries.get('es6')?.tags).toEqual(['JavaScript']);
    expect(entries.get('dotnet-cli')?.tags).toEqual(['C#']);
    expect(entries.get('multi')?.tags).toEqual(['JavaScript', 'Swift']);

    // Dot in slug preserved
    expect(entries.get('package.json')?.displayTitle).toBe('package.json');
    expect(entries.get('package.json')?.primaryCategory).toBe('Nodejs');
  });
});

describe('cleaner', () => {
  it('strips rehype comments, ignore spans, and Fechin attrs strictly outside code fences', () => {
    const raw = [
      'Normal text <!--rehype:className=wrap-text-->',
      '<!--rehype:ignore:start-->',
      'Secret widget line',
      '<!--rehype:ignore:end-->',
      '### Title {.cols-2 .row-span-2}',
      'Inline code example: `<!--rehype:class=home-card-->` stays intact.',
      '',
      '```markdown',
      '<!--rehype:className=must-stay-inside-fence-->',
      '### Heading {.cols-2}',
      '<pur>keep inside fence</pur>',
      '```',
      '',
      '~~~~html',
      '<!--rehype:ignore:start-->',
      'keep inside tilde fence',
      '<!--rehype:ignore:end-->',
      '~~~~',
      '',
      '<!--rehype:className=shortcuts-->',
    ].join('\r\n');

    const { cleaned, isShortcuts } = cleanMarkdownBody(raw);
    expect(isShortcuts).toBe(true);
    expect(cleaned).not.toContain('Secret widget line');
    expect(cleaned).not.toContain('className=wrap-text');
    expect(cleaned).not.toContain('{.cols-2 .row-span-2}');
    expect(cleaned).toContain('`<!--rehype:class=home-card-->`');
    expect(cleaned).toContain('<!--rehype:className=must-stay-inside-fence-->');
    expect(cleaned).toContain('### Heading {.cols-2}');
    expect(cleaned).toContain('<pur>keep inside fence</pur>');
    expect(cleaned).toContain('keep inside tilde fence');
  });

  it('unwraps allowlisted tags while preserving CLI placeholders like <file> and <package>', () => {
    const raw = [
      'Run <pur>chmod</pur> <yel>755</yel> <red>danger</red> on <file> and <package> with <command> <name> <type>.',
      'Press <kbd>Ctrl</kbd> + <kbd>C</kbd>, H<sub>2</sub>O and x<sup>2</sup>.<br/>Next line.',
      '| Col A | Col B |',
      '| --- | --- |',
      '| line1<br>line2 | <file> |',
    ].join('\n');

    const { cleaned } = cleanMarkdownBody(raw);
    expect(cleaned).toContain('Run chmod 755 danger on <file> and <package> with <command> <name> <type>.');
    expect(cleaned).toContain('Press Ctrl + C, H2O and x2.');
    expect(cleaned).toContain('| line1 line2 | <file> |');
    expect(cleaned).not.toContain('<pur>');
    expect(cleaned).not.toContain('<yel>');
    expect(cleaned).not.toContain('<red>');
    expect(cleaned).not.toContain('<kbd>');
    expect(cleaned).not.toContain('<sub>');
    expect(cleaned).not.toContain('<sup>');
  });

  it('normalizes headerless Markdown tables without dummy :- header cells', () => {
    const raw = [
      ':- | -',
      ':- | -',
      '`Ctrl` `P` | Quick open',
      '`Ctrl` `F` | Find',
      '',
      '| :- | - | - |',
      '| --- | --- | --- |',
      '| a | b | c |',
    ].join('\n');

    const { cleaned } = cleanMarkdownBody(raw);
    expect(cleaned).not.toMatch(/^\s*\|?\s*:-\s*\|/m);
    expect(cleaned).toContain('|  |  |');
    expect(cleaned).toContain('| --- | --- |');
    expect(cleaned).toContain('`Ctrl` `P` | Quick open');
    expect(cleaned).toContain('|  |  |  |');
    expect(cleaned).toContain('| --- | --- | --- |');
    expect(cleaned).toContain('| a | b | c |');
  });

  it('converts raw HTML tables into clean Markdown tables without losing content', () => {
    const raw = [
      '<table>',
      '  <thead>',
      '    <tr><th>Name</th><th>Age</th></tr>',
      '  </thead>',
      '  <tbody>',
      '    <tr><td>Roberta</td><td>39</td></tr>',
      '    <tr><td>Oliver</td><td>25</td></tr>',
      '  </tbody>',
      '</table>',
    ].join('\n');

    const { cleaned } = cleanMarkdownBody(raw);
    expect(cleaned).not.toContain('<table>');
    expect(cleaned).toContain('| Name | Age |');
    expect(cleaned).toContain('| --- | --- |');
    expect(cleaned).toContain('| Roberta | 39 |');
    expect(cleaned).toContain('| Oliver | 25 |');
  });

  it('drops chmod-style interactive html preview <script> widgets', () => {
    const raw = [
      'Useful prose before.',
      '',
      '```html preview',
      '<script type="text/javascript">',
      '  console.log("interactive widget");',
      '</script>',
      '```',
      '',
      'Useful prose after.',
    ].join('\n');

    const { cleaned } = cleanMarkdownBody(raw);
    expect(cleaned).toContain('Useful prose before.');
    expect(cleaned).toContain('Useful prose after.');
    expect(cleaned).not.toContain('interactive widget');
  });
});

describe('mdParser', () => {
  it('distinguishes Setext H1/H2 from <hr> and ignores # comments inside code fences', () => {
    const md = [
      'Sample CLI 备忘清单',
      '===',
      '',
      '[![Build](https://img.shields.io/badge/build-passing-green)](https://example.com)',
      '![Status](https://badgen.net/badge/status/ok)',
      '',
      'Clean intro describing [other tool](./npm.md) and [self](./sample.md).',
      '',
      '入门',
      '----',
      '',
      '### 基础命令',
      '',
      '```bash',
      '# This is a shell comment, NOT an H1 heading!',
      '## Also a comment, NOT an H2!',
      'git status',
      '```',
      '',
      '---',
      '',
      'Paragraph after horizontal rule.',
      '',
      '### 隐藏标题卡片',
      '<!--rehype:style=display:none;-->',
      '',
      'Hidden H3 content must still be preserved.',
    ].join('\n');

    const doc = parseMarkdownDoc('sample', md);
    expect(doc.title).toBe('Sample CLI 备忘清单');
    expect(doc.displayTitle).toBe('Sample CLI');
    expect(doc.sourceType).toBe('fallback');
    expect(doc.intro).toBe('Clean intro describing [other tool](./npm.md) and [self](./sample.md).');
    expect(doc.intro).not.toContain('shields.io');
    expect(doc.intro).not.toContain('badgen.net');
    expect(doc.links).toEqual(['npm']);

    expect(doc.cards).toHaveLength(2);
    expect(doc.cards[0]!.cardId).toBe('sample#s0c0p0');
    expect(doc.cards[0]!.sectionH2).toBe('入门');
    expect(doc.cards[0]!.cardH3).toBe('基础命令');
    expect(doc.cards[0]!.codeText).toContain('git status');
    expect(doc.cards[0]!.proseText).toContain('Paragraph after horizontal rule.');
    expect(doc.cards[0]!.proseText).not.toContain('git status');

    expect(doc.cards[1]!.cardId).toBe('sample#s0c1p0');
    expect(doc.cards[1]!.cardH3).toBe('隐藏标题卡片');
    expect(doc.cards[1]!.bodyMd).toContain('Hidden H3 content must still be preserved.');
  });

  it('supports optional YAML frontmatter fallback when catalogEntry is absent', () => {
    const md = [
      '---',
      'title: Custom Docker Sheet',
      'categories: [DevOps, Containers]',
      'tags:',
      '  - docker',
      '  - js',
      'aliases: [dkr, container-sheet]',
      'intro: Fast reference for containers.',
      '---',
      '',
      '## Basics',
      '',
      '### Run Container',
      '',
      '```bash',
      'docker run --rm alpine',
      '```',
    ].join('\n');

    const doc = parseMarkdownDoc('custom-docker', md);
    expect(doc.sourceType).toBe('frontmatter');
    expect(doc.title).toBe('Custom Docker Sheet');
    expect(doc.displayTitle).toBe('Custom Docker Sheet');
    expect(doc.categories).toEqual(['DevOps', 'Containers']);
    expect(doc.category).toBe('DevOps');
    expect(doc.tags).toEqual(['Docker', 'JavaScript']);
    expect(doc.aliases).toContain('dkr');
    expect(doc.aliases).toContain('container-sheet');
    expect(doc.intro).toBe('Fast reference for containers.');
    expect(doc.cards).toHaveLength(1);
    expect(doc.cards[0]!.cardType).toBe('code');
    expect(doc.cards[0]!.lineStart).toBeGreaterThan(10);
  });

  it('keeps H2 sections with no H3 children (and H2 intro prose) as cardIdx = 0', () => {
    const md = [
      'Nav Guide',
      '===',
      '',
      'Section One',
      '---',
      '',
      '[Tool A](https://a.example)',
      '[Tool B](https://b.example)',
      '',
      'Section Two',
      '---',
      '',
      'Section two intro prose.',
      '',
      '### First H3',
      '',
      'First H3 body.',
    ].join('\n');

    const doc = parseMarkdownDoc('nav', md);
    expect(doc.cards).toHaveLength(3);
    expect(doc.cards[0]!.cardId).toBe('nav#s0c0p0');
    expect(doc.cards[0]!.sectionH2).toBe('Section One');
    expect(doc.cards[0]!.cardH3).toBe('');

    expect(doc.cards[1]!.cardId).toBe('nav#s1c0p0');
    expect(doc.cards[1]!.sectionH2).toBe('Section Two');
    expect(doc.cards[1]!.cardH3).toBe('');
    expect(doc.cards[1]!.bodyMd).toContain('Section two intro prose.');

    expect(doc.cards[2]!.cardId).toBe('nav#s1c1p0');
    expect(doc.cards[2]!.cardH3).toBe('First H3');
  });

  it('splits oversized H3 cards at H4 boundaries and oversized tables by rows repeating header', () => {
    const tableRows = Array.from(
      { length: 90 },
      (_, idx) => `| UTC+${idx % 12} | Region/City_${idx} | Country_${idx} | Major City Alpha ${idx}, Beta ${idx}, Gamma ${idx} |`,
    );

    const md = [
      'Big Reference',
      '===',
      '',
      '## Large Section',
      '',
      '### Huge Table Card',
      '',
      '| Offset | Zone | Country | Cities |',
      '| --- | --- | --- | --- |',
      ...tableRows,
      '',
      '### Huge H4 Card',
      '',
      '#### Part A',
      '',
      '```ts',
      ...Array.from({ length: 45 }, (_, i) => `const valueA_${i} = computeSomething(${i}, "payload-alpha-${i}");`),
      '```',
      '',
      '#### Part B',
      '',
      '```ts',
      ...Array.from({ length: 45 }, (_, i) => `const valueB_${i} = computeSomething(${i}, "payload-beta-${i}");`),
      '```',
    ].join('\n');

    const doc = parseMarkdownDoc('big-ref', md);

    const tableCards = doc.cards.filter((c) => c.cardH3 === 'Huge Table Card');
    expect(tableCards.length).toBeGreaterThan(1);
    for (let i = 0; i < tableCards.length; i++) {
      const c = tableCards[i]!;
      expect(c.partIdx).toBe(i);
      expect(c.cardId).toBe(`big-ref#s0c0p${i}`);
      expect(c.bodyMd.startsWith('| Offset | Zone | Country | Cities |\n| --- | --- | --- | --- |')).toBe(true);
      expect(c.cardType).toBe('table');
    }

    const h4Cards = doc.cards.filter((c) => c.cardH3 === 'Huge H4 Card');
    expect(h4Cards.length).toBeGreaterThanOrEqual(2);
    // Verify no fenced code block was ever torn open
    for (const c of h4Cards) {
      const fenceTicks = c.bodyMd.match(/^```/gm) ?? [];
      expect(fenceTicks.length % 2).toBe(0);
    }
  });

  it('estimates tokens conservatively for CJK + English + punctuation', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('git commit -m "init"')).toBeGreaterThan(3);
    expect(estimateTokens('撤销本地提交并恢复暂存区')).toBeGreaterThanOrEqual(18);
  });
});

describe('tokenizer', () => {
  it('segments CJK + English via Intl.Segmenter while preserving CLI flags and code symbols', () => {
    const segmented = segmentForFts(
      '使用 git diff --staged 和 rm -rf 处理 C++ 与 C# 项目的 .gitignore、v-for 和 package.json',
    );
    const tokens = segmented.split(/\s+/);

    expect(tokens).toContain('--staged');
    expect(tokens).toContain('-rf');
    expect(tokens.some((t) => t.toLowerCase() === 'c++')).toBe(true);
    expect(tokens.some((t) => t.toLowerCase() === 'c#')).toBe(true);
    expect(tokens).toContain('.gitignore');
    expect(tokens).toContain('v-for');
    expect(tokens).toContain('package.json');
    // Sub-parts also emitted so partial queries work with FTS5 tokenchars
    expect(tokens).toContain('staged');
    expect(tokens).toContain('package');
    expect(tokens).toContain('json');
    // CJK words segmented cleanly
    expect(segmented).toContain('使用');
    expect(segmented).toContain('处理');
  });

  it('tokenizes cards and docs into TokenizedCard records', () => {
    const doc = parseMarkdownDoc(
      'git',
      'Git 备忘清单\n===\n\n入门\n---\n\n### 撤销更改\n\n```shell\ngit diff --staged\n```\n',
    );
    const tokenized = tokenizeDocCards(doc);
    expect(tokenized).toHaveLength(1);

    const card = tokenized[0]!;
    expect(card.docTitleSeg).toContain('Git');
    expect(card.sectionH2Seg).toContain('入门');
    expect(card.cardH3Seg).toContain('撤销');
    expect(card.codeTextSeg).toContain('--staged');
    expect(card.trigramText).toContain('git diff --staged');

    const direct = tokenizeCardForFts('Git', doc.cards[0]!);
    expect(direct.codeTextSeg).toContain('--staged');
  });
});

describe.skipIf(!HAS_LIVE_CORPUS)('live corpus smoke checks', () => {
  const readmeRaw = HAS_LIVE_CORPUS
    ? fs.readFileSync(path.join(REFERENCE_ROOT, 'README.md'), 'utf8')
    : '';
  const catalog = HAS_LIVE_CORPUS
    ? parseReadmeCatalog(readmeRaw)
    : { entries: new Map<string, CatalogEntry>(), warnings: [] };

  const parseRealDoc = (slug: string) => {
    const raw = fs.readFileSync(path.join(REFERENCE_ROOT, 'docs', `${slug}.md`), 'utf8');
    return parseMarkdownDoc(slug, raw, catalog.entries.get(slug));
  };

  it('parses real README.md covering all docs on disk with 0 warnings', () => {
    const diskSlugs = fs
      .readdirSync(path.join(REFERENCE_ROOT, 'docs'))
      .filter((f) => f.endsWith('.md'))
      .map((f) => f.slice(0, -3));

    expect(catalog.warnings).toEqual([]);
    expect(catalog.entries.size).toBe(diskSlugs.length);

    // Lua appears in both 正在建设中 and 编程; must keep isWip = true and category 编程
    const lua = catalog.entries.get('lua');
    expect(lua?.isWip).toBe(true);
    expect(lua?.categories).toContain('编程');
    expect(lua?.categories).not.toContain('正在建设中...');

    // Dirty tags normalized on real README
    expect(catalog.entries.get('swiftui')?.tags).toContain('Swift');
    expect(catalog.entries.get('es6')?.tags).toContain('JavaScript');
    expect(catalog.entries.get('dotnet-cli')?.tags).toContain('C#');
  });

  it('parses tricky real docs: git, vscode, chmod, time-zones, package.json, colors-named, feds', () => {
    const git = parseRealDoc('git');
    expect(git.sourceType).toBe('readme-catalog');
    expect(git.cards.length).toBeGreaterThan(10);
    expect(git.cards.some((c) => c.codeText.includes('--staged'))).toBe(true);
    expect(git.cards.every((c) => !c.bodyMd.includes('<!--rehype:'))).toBe(true);

    const vscode = parseRealDoc('vscode');
    expect(vscode.hasShortcuts).toBe(true);
    expect(vscode.cards.length).toBeGreaterThan(5);
    expect(vscode.cards.every((c) => c.cardType === 'shortcuts')).toBe(true);
    expect(vscode.cards.every((c) => !/^\|\s*-\s*\|\s*-\s*\|/m.test(c.bodyMd))).toBe(true);

    const chmod = parseRealDoc('chmod');
    expect(chmod.cards.length).toBeGreaterThan(5);
    // Interactive JS generator widget dropped cleanly
    expect(chmod.cards.every((c) => !c.bodyMd.includes('octal_to_check_and_txt'))).toBe(true);
    expect(chmod.cards.every((c) => !c.bodyMd.includes('代码用于网站请忽略不要删除'))).toBe(true);
    // CLI placeholders inside code/prose preserved
    expect(chmod.cards.some((c) => c.bodyMd.includes('<permissions>') && c.bodyMd.includes('<file>'))).toBe(true);

    const tz = parseRealDoc('time-zones');
    const tzTableCards = tz.cards.filter((c) => c.cardH3 === '完整代码');
    expect(tzTableCards.length).toBeGreaterThan(3); // Split oversized 425-row table!
    for (const c of tzTableCards) {
      expect(c.bodyMd).toContain('UTC (协调世界时) | 时区 | 国家 | 时区主要城市');
    }

    const pkg = parseRealDoc('package.json');
    expect(pkg.id).toBe('package.json');
    expect(pkg.links).toContain('npm');
    expect(pkg.cards.length).toBeGreaterThan(10);

    const colors = parseRealDoc('colors-named');
    expect(colors.cards.length).toBeGreaterThan(1);
    // Hidden H3 (`style=display:none;`) content preserved, HTML table converted, rehype stripped
    expect(colors.cards.some((c) => c.bodyMd.includes('aliceblue'))).toBe(true);
    expect(colors.cards.every((c) => !c.bodyMd.includes('<!--rehype:'))).toBe(true);
    expect(colors.cards.every((c) => !c.bodyMd.includes('<table'))).toBe(true);

    const feds = parseRealDoc('feds');
    expect(feds.cards.length).toBeGreaterThan(5);
    expect(feds.cards.every((c) => c.cardH3 === '' && c.cardIdx === 0)).toBe(true);
    expect(feds.cards.some((c) => c.bodyMd.includes('MDN Web Docs'))).toBe(true);
  });

  it('parses and tokenizes all live corpus docs with 0 duplicate cardIds, 0 empty docs, and 0 leaked rehype comments outside code', () => {
    const docsDir = path.join(REFERENCE_ROOT, 'docs');
    const files = fs.readdirSync(docsDir).filter((f) => f.endsWith('.md'));
    let totalCards = 0;
    const leakedRehype: string[] = [];
    const emptyDocs: string[] = [];

    for (const file of files) {
      const slug = file.slice(0, -3);
      const doc = parseRealDoc(slug);
      if (doc.cards.length === 0) emptyDocs.push(slug);

      const seenIds = new Set<string>();
      for (const card of doc.cards) {
        expect(seenIds.has(card.cardId), `duplicate cardId ${card.cardId}`).toBe(false);
        seenIds.add(card.cardId);

        // Verify no leaked `<!--rehype:` outside fenced code blocks and inline code spans
        const lines = card.bodyMd.split('\n');
        let inFence = false;
        let fenceChar = '';
        let fenceLen = 0;
        for (const line of lines) {
          if (inFence) {
            const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
            if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) {
              inFence = false;
            }
            continue;
          }
          const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
          if (open && (open[1]![0] !== '`' || !(open[2] ?? '').includes('`'))) {
            inFence = true;
            fenceChar = open[1]![0]!;
            fenceLen = open[1]!.length;
            continue;
          }
          const withoutInlineCode = line.replace(/`+[^`]*`+/g, '');
          if (/<!--\s*rehype:/i.test(withoutInlineCode)) {
            leakedRehype.push(`${card.cardId}: ${line.slice(0, 80)}`);
          }
        }
        expect(inFence, `unclosed fence in ${card.cardId}`).toBe(false);
      }

      const tokenized = tokenizeDocCards(doc);
      expect(tokenized).toHaveLength(doc.cards.length);
      totalCards += doc.cards.length;
    }

    expect(emptyDocs).toEqual([]);
    expect(leakedRehype).toEqual([]);
    expect(totalCards).toBeGreaterThan(2000);
  });
});
