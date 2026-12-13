import {
  App,
  ButtonComponent,
  Editor,
  ItemView,
  MarkdownView,
  Menu,
  Modal,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TAbstractFile,
    TFile,
    TFolder,
    WorkspaceLeaf,
  moment,
  normalizePath,
  requestUrl,
} from 'obsidian';
import { LanguageSetting, resolveLanguage, setLanguage, t } from './i18n';
import { RangeSetBuilder, StateEffect, StateField } from '@codemirror/state';
import { Decoration, DecorationSet, EditorView } from '@codemirror/view';

const VIEW_TYPE_SPELLER = 'moonkata-speller-view';
const DAUM_SPELLCHECK_URL = 'https://dic.daum.net/grammar_checker.do';

type SpellErrorCategory = 'spell' | 'space' | 'space_spell' | 'doubt' | 'stat' | 'other';
type CorrectionStatus = 'pending' | 'accepted' | 'ignored';
type FilterTab = 'all' | 'spell' | 'space' | 'doubt';
type SidebarTab = 'note' | 'summary';
type QuoteTargetStyle = 'curly' | 'straight' | 'keep';
type EllipsisTargetStyle = 'six-dots' | 'single' | 'three-dots' | 'keep';

interface MoonKataSettings {
  language: LanguageSetting;
  chunkMaxChars: number;
  excludeDialogue: boolean;
  skipFrontmatter: boolean;
  showInlineUnderlines: boolean;
  autoBackupBeforeApplyAll: boolean;
  backupFolder: string;
  quoteTargetStyle: QuoteTargetStyle;
  thoughtQuoteTargetStyle: QuoteTargetStyle;
  ellipsisTargetStyle: EllipsisTargetStyle;
  customDictionary: string[];
    perFileDictionary: Record<string, string[]>;
    perFileDictionaryFiles: Record<string, string[]>;
  }

const DEFAULT_SETTINGS: MoonKataSettings = {
  language: 'auto',
  chunkMaxChars: 950,
  excludeDialogue: false,
  skipFrontmatter: true,
  showInlineUnderlines: true,
  autoBackupBeforeApplyAll: true,
  backupFolder: '글고침_백업',
  quoteTargetStyle: 'curly',
  thoughtQuoteTargetStyle: 'curly',
  ellipsisTargetStyle: 'single',
  customDictionary: [],
    perFileDictionary: {},
    perFileDictionaryFiles: {},
  };

interface TextChunk {
  index: number;
  text: string;
  startOffset: number;
  endOffset: number;
}

interface SpellErrorItem {
  id: string;
  filePath: string;
  chunkIndex: number;
  globalStart: number;
  globalEnd: number;
  type: SpellErrorCategory;
  original: string;
  suggestion: string;
  helps: string[];
  inDialogue: boolean;
  status: CorrectionStatus;
}

interface FileCheckRecord {
  file: TFile;
  title: string;
  errors: SpellErrorItem[];
  status: 'pending' | 'checking' | 'done' | 'error';
  errorMessage?: string;
}

interface UnderlineSpec {
  from: number;
  to: number;
  type: SpellErrorCategory;
}

const setSpellerDecorationsEffect = StateEffect.define<UnderlineSpec[]>();

function getUnderlineClass(type: SpellErrorCategory): string {
  switch (type) {
    case 'space':
      return 'moonkata-underline-space';
    case 'doubt':
    case 'stat':
    case 'other':
      return 'moonkata-underline-doubt';
    case 'spell':
    case 'space_spell':
    default:
      return 'moonkata-underline-spell';
  }
}

const spellerDecorationsField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(decorations, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setSpellerDecorationsEffect)) {
        const specs = [...effect.value]
          .filter((item) => item.from >= 0 && item.to > item.from && item.to <= tr.state.doc.length)
          .sort((a, b) => a.from - b.from || a.to - b.to);

        const builder = new RangeSetBuilder<Decoration>();
        let lastEnd = 0;
        for (const spec of specs) {
          if (spec.from < lastEnd) continue;
          builder.add(
            spec.from,
            spec.to,
            Decoration.mark({ class: getUnderlineClass(spec.type) })
          );
          lastEnd = spec.to;
        }
        return builder.finish();
      }
    }

    if (tr.docChanged) {
      return decorations.map(tr.changes);
    }

    return decorations;
  },
  provide: (field) => EditorView.decorations.from(field),
});

function countEojeol(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function stripOuterPunctuation(word: string): string {
  return word.replace(/^[“"‘'「『([]+|[”"’'」』)\],.?!…]+$/g, '').trim();
}

function cleanDictionaryWord(word: string): string {
  return stripOuterPunctuation(word.trim());
}

const EXCEPTION_PARTICLE_EXACT =
  /^(?:이|가|은|는|을|를|의|에|에서|에게|한테|께서|께|로|으로|와|과|도|만|부터|까지|쯤|이랑|랑|이나|나|밖에|조차|마저)$/;
const EXCEPTION_PARTICLE_PREFIX =
  /^(?:은|는|을|를|의|에|에서|에게|한테|께서|께|로|으로|와|과|도|만|부터|까지|쯤|이랑|랑|이나|나|밖에|조차|마저)/;
const EXCEPTION_ENDING = /^(?:이다|입니다|이에요|인가|라고|라는|란|이든|든지|이라도)/;

function isExceptionBoundary(char: string | undefined): boolean {
  if (char === undefined) return true;
  return /\s/.test(char) || /[,.?!…()\u005B\]{}<>"'“”‘’「」『』:;/-]/.test(char);
}

function hasExceptionContinuation(text: string): boolean {
  return EXCEPTION_PARTICLE_EXACT.test(text)
    || EXCEPTION_PARTICLE_PREFIX.test(text)
    || EXCEPTION_ENDING.test(text);
}

function isDictionaryException(original: string, word: string): boolean {
  const text = original.trim();
  if (!word) return false;
  if (text === word) return true;

  let index = text.indexOf(word);
  while (index >= 0) {
    const before = index > 0 ? text[index - 1] : undefined;
        const afterIndex = index + word.length;
        const after = afterIndex < text.length ? text[afterIndex] : undefined;
    if (isExceptionBoundary(before) && isExceptionBoundary(after)) return true;
    if (isExceptionBoundary(before) && hasExceptionContinuation(text.slice(afterIndex))) return true;
    index = text.indexOf(word, index + 1);
  }
  return false;
}

function parseDictionaryWords(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((item): item is string => typeof item === 'string')
          .map((item) => cleanDictionaryWord(item))
          .filter(Boolean);
      }
    } catch {
      // Fall through to line/comma parsing.
    }
  }

  const words: string[] = [];
  for (const line of text.split(String.fromCharCode(10))) {
    for (const part of line.split(',')) {
      const cleaned = cleanDictionaryWord(part);
      if (cleaned) words.push(cleaned);
    }
  }
  return words;
}

function stripMarkdownFrontmatter(text: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)\r?\n?/.exec(text);
  return match ? text.slice(match[0].length) : text;
}

function parseMarkdownDictionaryWords(text: string): string[] {
  const withoutFrontmatter = stripMarkdownFrontmatter(text).replace(/<!--[\s\S]*?-->/g, '');
  const trimmed = withoutFrontmatter.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((item): item is string => typeof item === 'string')
          .map((item) => cleanDictionaryWord(item))
          .filter(Boolean);
      }
    } catch {
      // Fall through to line/comma parsing.
    }
  }

  const words: string[] = [];
  let inCodeFence = false;
  for (const rawLine of withoutFrontmatter.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^```|^~~~/.test(line)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;
    if (/^#{1,6}\s/.test(line)) continue;
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(line)) continue;
    if (/^\|/.test(line)) continue;
    if (/^[-*+]$/.test(line) || /^\d+[.)]$/.test(line)) continue;

    let working = line;
    working = working.replace(/^\s*[-*+]\s+/, '');
    working = working.replace(/^\s*\d+[.)]\s+/, '');
    working = working.replace(/^\s*\[[ xX]\]\s+/, '');
    working = working.replace(/^\s*>\s?/, '');
    working = working.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
    working = working.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    working = working.replace(/`([^`]*)`/g, '$1');
    working = working.replace(/\*\*([^*]+)\*\*/g, '$1');
    working = working.replace(/__([^_]+)__/g, '$1');
    working = working.replace(/\*([^*]+)\*/g, '$1');
    working = working.replace(/~~([^~]+)~~/g, '$1');
    if (/^https?:\/\//i.test(working)) continue;

    const cleaned = cleanDictionaryWord(working);
    if (!cleaned) continue;
    for (const part of cleaned.split(',')) {
      const cleanPart = cleanDictionaryWord(part);
      if (cleanPart) words.push(cleanPart);
    }
  }
  return words;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findLastBoundary(text: string, regex: RegExp, minLocalOffset: number): number {
  let lastEnd = -1;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const endPos = match.index + match[0].length;
    if (endPos >= minLocalOffset) {
      lastEnd = endPos;
    }
  }
  return lastEnd;
}

function splitTextIntoChunks(
  fullText: string,
  startAtOffset: number,
  maxChars: number,
  maxEojeol = 260
): TextChunk[] {
  if (!fullText || startAtOffset >= fullText.length) return [];

  const chunks: TextChunk[] = [];
  let cursor = startAtOffset;
  let index = 0;

  while (cursor < fullText.length) {
    const remaining = fullText.slice(cursor);
    if (remaining.length <= maxChars && countEojeol(remaining) <= maxEojeol) {
      chunks.push({
        index,
        text: remaining,
        startOffset: cursor,
        endOffset: fullText.length,
      });
      break;
    }

    let hardEnd = Math.min(fullText.length, cursor + maxChars);
    const candidate = fullText.slice(cursor, hardEnd);

    if (countEojeol(candidate) > maxEojeol) {
      const tokenRegex = /\S+\s*/g;
      let match: RegExpExecArray | null;
      let eojeolSeen = 0;
      let limitEnd = cursor;
      while ((match = tokenRegex.exec(candidate)) !== null) {
        eojeolSeen += 1;
        if (eojeolSeen > maxEojeol) break;
        limitEnd = cursor + match.index + match[0].length;
      }
      if (limitEnd > cursor) {
        hardEnd = Math.min(hardEnd, limitEnd);
      }
    }

    const minSearchStart = cursor + Math.max(1, Math.floor((hardEnd - cursor) * 0.35));
    const sliceWindow = fullText.slice(cursor, hardEnd);
    let splitEnd = -1;

    const paraMatch = findLastBoundary(sliceWindow, /\r?\n\s*\r?\n/g, minSearchStart - cursor);
    if (paraMatch !== -1) splitEnd = cursor + paraMatch;

    if (splitEnd === -1) {
      const lineMatch = findLastBoundary(sliceWindow, /\r?\n/g, minSearchStart - cursor);
      if (lineMatch !== -1) splitEnd = cursor + lineMatch;
    }

    if (splitEnd === -1) {
      const sentenceMatch = findLastBoundary(
        sliceWindow,
        /[.!?…]["'”’」』)]*\s+/g,
        minSearchStart - cursor
      );
      if (sentenceMatch !== -1) splitEnd = cursor + sentenceMatch;
    }

    if (splitEnd === -1) {
      const spaceMatch = findLastBoundary(sliceWindow, /\s+/g, minSearchStart - cursor);
      if (spaceMatch !== -1) splitEnd = cursor + spaceMatch;
    }

    if (splitEnd === -1 || splitEnd <= cursor) {
      splitEnd = hardEnd;
    }

    chunks.push({
      index,
      text: fullText.slice(cursor, splitEnd),
      startOffset: cursor,
      endOffset: splitEnd,
    });

    cursor = splitEnd;
    index += 1;
  }

  return chunks;
}

function getFrontmatterEndOffset(text: string): number {
  const match = text.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  return match ? match[0].length : 0;
}

function buildRangeChecker(fullText: string, pairs: Array<[string, string]>): (offset: number) => boolean {
  const ranges: Array<[number, number]> = [];

  for (const [openCh, closeCh] of pairs) {
    let openIdx = -1;
    let i = 0;
    while (i < fullText.length) {
      if (openIdx === -1 && fullText.startsWith(openCh, i)) {
        openIdx = i;
        i += openCh.length;
      } else if (openIdx !== -1 && fullText.startsWith(closeCh, i)) {
        ranges.push([openIdx, i + closeCh.length]);
        openIdx = -1;
        i += closeCh.length;
      } else {
        i += 1;
      }
    }
  }

  return (offset: number) => ranges.some(([s, e]) => offset >= s && offset < e);
}

function buildProtectedMarkdownRanges(fullText: string, skipFrontmatter: boolean): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];

  if (skipFrontmatter) {
    const fmEnd = getFrontmatterEndOffset(fullText);
    if (fmEnd > 0) ranges.push([0, fmEnd]);
  }

  const patterns = [
    /```[\s\S]*?```/g,
    /`[^`\n]+`/g,
    /\[\[[^\]]+\]\]/g,
    /https?:\/\/[^\s)>\]]+/g,
  ];

  for (const regex of patterns) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(fullText)) !== null) {
      ranges.push([match.index, match.index + match[0].length]);
    }
  }

  return ranges.sort((a, b) => a[0] - b[0]);
}


function buildDialogueChecker(fullText: string): (offset: number) => boolean {
  const directionalChecker = buildRangeChecker(fullText, [
    ['“', '”'],
    ['‘', '’'],
    ['「', '」'],
    ['『', '』'],
  ]);

  const asciiRanges: Array<[number, number]> = [];
  const lines = fullText.split('\n');
  let lineOffset = 0;
  for (const line of lines) {
    let openDouble = -1;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '"') {
        if (openDouble === -1) openDouble = i;
        else {
          asciiRanges.push([lineOffset + openDouble, lineOffset + i + 1]);
          openDouble = -1;
        }
      }
    }
    lineOffset += line.length + 1;
  }

  return (offset: number) =>
    directionalChecker(offset) || asciiRanges.some(([s, e]) => offset >= s && offset < e);
}

function convertQuoteStyleInLine(
  line: string,
  doubleQuoteStyle: QuoteTargetStyle,
  singleQuoteStyle: QuoteTargetStyle
): { text: string; changes: number } {
  let doubleOpen = false;
  let singleOpen = false;
  let result = '';
  let changes = 0;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? '';
    const prev = i > 0 ? (line[i - 1] ?? '') : '';
    const next = i + 1 < line.length ? (line[i + 1] ?? '') : '';
    const isStart = i === 0 || /[\s([{\-—–]/.test(prev);

    const isDouble = ch === '"' || ch === '“' || ch === '”';
    const isSingle = ch === "'" || ch === '‘' || ch === '’';

    if (isDouble && doubleQuoteStyle !== 'keep') {
      const open: boolean = !doubleOpen || isStart;
      result += doubleQuoteStyle === 'curly' ? (open ? '“' : '”') : '"';
      doubleOpen = open;
      changes += 1;
      continue;
    }

    if (isSingle && singleQuoteStyle !== 'keep') {
      const contraction = /[a-zA-Z]/.test(prev) && /[a-zA-Z]/.test(next);
      if (singleQuoteStyle === 'curly' && contraction) {
        result += ch;
        continue;
      }
      const open: boolean = !singleOpen || isStart;
      result += singleQuoteStyle === 'curly' ? (open ? '‘' : '’') : "'";
      singleOpen = open;
      changes += 1;
      continue;
    }

    result += ch;
  }

  return { text: result, changes };
}

function unifyPunctuationSegment(
  segment: string,
  quoteStyle: QuoteTargetStyle,
  thoughtQuoteStyle: QuoteTargetStyle,
  ellipsisStyle: EllipsisTargetStyle
): { text: string; changes: number } {
  let out = segment;
  let changes = 0;

  if (ellipsisStyle !== 'keep') {
    const target =
      ellipsisStyle === 'six-dots' ? '……' : ellipsisStyle === 'single' ? '…' : '...';
    out = out.replace(/……|…|\.{3,}/g, (m) => {
      if (m !== target) changes += 1;
      return target;
    });
  }

  if (quoteStyle !== 'keep' || thoughtQuoteStyle !== 'keep') {
    const paragraphs = out.split('\n');
    const converted = paragraphs.map((line) =>
      convertQuoteStyleInLine(line, quoteStyle, thoughtQuoteStyle),
    );
    out = converted.map((part) => part.text).join('\n');
    changes += converted.reduce((sum, part) => sum + part.changes, 0);
  }

  return { text: out, changes };
}

function unifyPunctuationInDocument(
  fullText: string,
  skipFrontmatter: boolean,
  quoteStyle: QuoteTargetStyle,
  thoughtQuoteStyle: QuoteTargetStyle,
  ellipsisStyle: EllipsisTargetStyle
): { text: string; changes: number } {
  const protectedRanges = buildProtectedMarkdownRanges(fullText, skipFrontmatter);
  if (protectedRanges.length === 0) {
    return unifyPunctuationSegment(fullText, quoteStyle, thoughtQuoteStyle, ellipsisStyle);
  }

  let result = '';
  let cursor = 0;
  let totalChanges = 0;

  for (const [start, end] of protectedRanges) {
    if (end <= cursor) continue;
    if (start > cursor) {
      const part = unifyPunctuationSegment(fullText.slice(cursor, start), quoteStyle, thoughtQuoteStyle, ellipsisStyle);
      result += part.text;
      totalChanges += part.changes;
    }
    const safeStart = Math.max(cursor, start);
    result += fullText.slice(safeStart, end);
    cursor = end;
  }

  if (cursor < fullText.length) {
    const tail = unifyPunctuationSegment(fullText.slice(cursor), quoteStyle, thoughtQuoteStyle, ellipsisStyle);
    result += tail.text;
    totalChanges += tail.changes;
  }

  return { text: result, changes: totalChanges };
}

function findTokenMatch(
  sourceText: string,
  token: string,
  fromCursor: number
): { start: number; end: number } | null {
  if (!token) return null;

  const exactIdx = sourceText.indexOf(token, fromCursor);
  if (exactIdx !== -1 && exactIdx - fromCursor <= 250) {
    return { start: exactIdx, end: exactIdx + token.length };
  }

  const parts = token.trim().split(/\s+/).map(escapeRegExp);
  if (parts.length > 1) {
    const flexRegex = new RegExp(parts.join('\\s+'), 'g');
    flexRegex.lastIndex = fromCursor;
    const match = flexRegex.exec(sourceText);
    if (match && match.index - fromCursor <= 250) {
      return { start: match.index, end: match.index + match[0].length };
    }
  }

  if (exactIdx !== -1) {
    return { start: exactIdx, end: exactIdx + token.length };
  }

  return null;
}

function normalizeCategory(rawType: string | null): SpellErrorCategory {
  switch (rawType) {
    case 'spell':
    case 'space':
    case 'space_spell':
    case 'doubt':
    case 'stat':
      return rawType;
    default:
      return 'other';
  }
}

function getCategoryLabel(type: SpellErrorCategory): string {
  switch (type) {
    case 'spell':
      return t('categorySpell');
    case 'space':
      return t('categorySpace');
    case 'space_spell':
      return t('categorySpaceSpell');
    case 'doubt':
      return t('categoryDoubt');
    case 'stat':
      return t('categoryStat');
    default:
      return t('categoryOther');
  }
}

function parseDaumHtml(
  html: string,
  chunkText: string
): Array<{
  localStart: number;
  localEnd: number;
  type: SpellErrorCategory;
  original: string;
  suggestion: string;
  helps: string[];
}> {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const contSpell = doc.querySelector('.cont_spell');
  if (!contSpell) return [];

  const results: Array<{
    localStart: number;
    localEnd: number;
    type: SpellErrorCategory;
    original: string;
    suggestion: string;
    helps: string[];
  }> = [];

  let cursor = 0;
  const children = Array.from(contSpell.children);

  for (const el of children) {
    const tag = el.tagName.toLowerCase();

    if (tag === 'span') {
      const tokenText = (el.textContent ?? '').trim();
      if (tokenText) {
        const match = findTokenMatch(chunkText, tokenText, cursor);
        if (match) cursor = match.end;
      }
      continue;
    }

    if (tag === 'a' && el.classList.contains('txt_spell')) {
      const errorInput = (el.getAttribute('data-error-input') ?? '').trim();
      const errorOutput = (el.getAttribute('data-error-output') ?? '').trim();
      const rawType = el.getAttribute('data-error-type');

      if (!errorInput || errorInput === errorOutput) continue;

      const helps = Array.from(el.querySelectorAll('#help li'))
        .map((li) => (li.textContent ?? '').trim())
        .filter(Boolean);

      const match = findTokenMatch(chunkText, errorInput, cursor);
      if (match) {
        cursor = match.end;
        results.push({
          localStart: match.start,
          localEnd: match.end,
          type: normalizeCategory(rawType),
          original: chunkText.slice(match.start, match.end),
          suggestion: errorOutput,
          helps,
        });
      }
    }
  }

  return results;
}

interface ExceptionDictionaryDefaults {
  folder: string;
  name: string;
}

class ExceptionDictionarySourceModal extends Modal {
  constructor(
    app: App,
    private defaults: ExceptionDictionaryDefaults,
    private onChoose: (path: string) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(t('addExceptionDictionary'));
    const content = this.contentEl.createDiv();
    content.createEl('p', { text: t('chooseExceptionDictionaryFile') });

    const buttons = content.createDiv({ cls: 'modal-button-container' });
    new ButtonComponent(buttons).setButtonText(t('loadFile')).setCta().onClick(() => {
      this.close();
      new ExceptionDictionaryPickerModal(this.app, this.onChoose).open();
    });
    new ButtonComponent(buttons).setButtonText(t('createNew')).onClick(() => {
      this.close();
      new CreateExceptionDictionaryModal(this.app, this.defaults, this.onChoose).open();
    });
    new ButtonComponent(buttons).setButtonText(t('cancel')).onClick(() => this.close());
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class ExceptionDictionaryPickerModal extends Modal {
  constructor(app: App, private onChoose: (path: string) => void) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(t('loadExceptionDictionary'));
    const content = this.contentEl.createDiv();
    const files = this.app.vault.getFiles()
          .filter((file) => /\.(md|txt|csv|json)$/i.test(file.path))
          .sort((a, b) => a.path.localeCompare(b.path));

        if (files.length === 0) {
          content.createEl('p', { text: t('noDictionaryFiles') });
    } else {
      content.createEl('p', { text: t('selectFileToConnect') });
      const list = content.createDiv({ cls: 'moonkata-exception-file-list' });
      for (const file of files) {
        const btn = list.createEl('button', { cls: 'moonkata-exception-file', text: file.path });
        btn.addEventListener('click', () => {
          this.close();
          this.onChoose(file.path);
        });
      }
    }

    new ButtonComponent(content.createDiv({ cls: 'modal-button-container' }))
      .setButtonText(t('cancel'))
      .onClick(() => this.close());
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class CreateExceptionDictionaryModal extends Modal {
  constructor(
    app: App,
    private defaults: ExceptionDictionaryDefaults,
    private onCreated: (path: string) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(t('createExceptionDictionary'));
    const content = this.contentEl.createDiv();
    content.createEl('p', { text: t('createDictionaryDesc') });

        content.createEl('label', { text: t('fileName'), cls: 'moonkata-modal-label' });
            const input = content.createEl('input', {
              type: 'text',
              cls: 'moonkata-modal-input',
              placeholder: t('dictionaryFilePlaceholder'),
            });
            input.value = this.defaults.name;

            const buttons = content.createDiv({ cls: 'modal-button-container' });
            new ButtonComponent(buttons).setButtonText(t('create')).setCta().onClick(() => {
              let name = input.value.trim();
              if (!name) {
                new Notice(t('enterFileName'));
                return;
              }
              if (!/\.(md|txt|csv|json)$/i.test(name)) name = `${name}.md`;
              const path = normalizePath(this.defaults.folder ? `${this.defaults.folder}/${name}` : name);
              if (this.app.vault.getAbstractFileByPath(path)) {
                new Notice(t('fileAlreadyExists'));
                return;
              }
              void this.app.vault.create(path, t('dictionaryFileContent')).then(() => {
                this.close();
                this.onCreated(path);
                void this.app.workspace.openLinkText(path, '', true);
              }).catch((error) => {
                console.error('MoonKata: failed to create exception dictionary file:', error);
                new Notice(t('couldNotCreateDictionary'));
              });
            });
            new ButtonComponent(buttons).setButtonText(t('cancel')).onClick(() => this.close());
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class MoonKataSpellerView extends ItemView {
  private plugin: MoonKataSpellerPlugin;
  private filter: FilterTab = 'all';
  private activeTab: SidebarTab = 'note';
  private showPunctuationBox = false;

  constructor(leaf: WorkspaceLeaf, plugin: MoonKataSpellerPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return VIEW_TYPE_SPELLER;
  }

  getDisplayText(): string {
    return t('viewTitle');
  }

  getIcon(): string {
    return 'spell-check';
  }

  setSidebarTab(tab: SidebarTab): void {
    this.activeTab = tab;
    this.render();
  }

  async onOpen(): Promise<void> {
    this.render();
  }

  private getExceptionDictionaryDefaults(): ExceptionDictionaryDefaults {
      const notePath = this.plugin.activeTargetPath;
      const note = notePath ? this.plugin.app.vault.getAbstractFileByPath(notePath) : null;
      const currentFolder = note instanceof TFile ? note.parent?.path ?? '' : '';
      const connected = notePath ? this.plugin.settings.perFileDictionaryFiles[notePath] ?? [] : [];
      let folder = currentFolder;
      if (connected.length > 0) {
        const firstPath = connected[0];
        const first = firstPath ? this.plugin.app.vault.getAbstractFileByPath(firstPath) : null;
        if (first instanceof TFile) folder = first.parent?.path ?? currentFolder;
      }
      const base = this.plugin.activeTargetTitle || t('noteFallback');
      return { folder, name: t('defaultDictionaryName', { base }) };
    }

    private async openExceptionDictionaryModal(): Promise<void> {
      if (!this.plugin.activeTargetPath) {
        new Notice(t('openNoteForDictionary'));
        return;
      }
      const connected = this.plugin.settings.perFileDictionaryFiles[this.plugin.activeTargetPath] ?? [];
      if (connected.length > 0) {
        const firstPath = connected[0];
        if (connected.length === 1 && firstPath) {
          await this.openExceptionDictionaryFile(firstPath);
        } else {
          await this.openCombinedExceptionDictionary(connected);
        }
        return;
      }
      new ExceptionDictionarySourceModal(
        this.plugin.app,
        this.getExceptionDictionaryDefaults(),
        (path) => void this.plugin.addExceptionDictionaryFile(this.plugin.activeTargetPath, path),
      ).open();
    }

    private async openExceptionDictionaryFile(path: string): Promise<void> {
      const file = this.plugin.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) {
        new Notice(t('dictionaryFileNotFound'));
        return;
      }
      await this.plugin.app.workspace.openLinkText(path, '', true);
    }

    private async openCombinedExceptionDictionary(paths: string[]): Promise<void> {
      const firstPath = paths[0];
      if (!firstPath) return;
      const first = this.plugin.app.vault.getAbstractFileByPath(firstPath);
      const folder = first instanceof TFile ? first.parent?.path ?? '' : '';
      const base = this.plugin.activeTargetTitle || t('noteFallback');
      const name = t('defaultCombinedDictionaryName', { base });
      const combinedPath = normalizePath(folder ? `${folder}/${name}` : name);
      const sections: string[] = [t('dictionaryCombinedTitle'), ''];
      let missing = 0;

      for (const path of paths) {
        const file = this.plugin.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile)) {
          missing += 1;
          continue;
        }
        const text = await this.plugin.app.vault.read(file);
        sections.push(`## ${path}`, text.trimEnd(), '');
      }

      const existing = this.plugin.app.vault.getAbstractFileByPath(combinedPath);
      if (existing instanceof TFile) {
        await this.plugin.app.vault.process(existing, () => sections.join('\n'));
      } else {
        await this.plugin.app.vault.create(combinedPath, sections.join('\n'));
      }
      await this.plugin.app.workspace.openLinkText(combinedPath, '', true);
      if (missing > 0) {
        new Notice(t('missingDictionariesExcluded', { count: missing }));
      }
    }

    render(): void {
      const container = this.contentEl;
    // Preserve scroll position before re-rendering
    const prevList = container.querySelector('.moonkata-list');
    const prevScrollTop = prevList ? prevList.scrollTop : 0;

    container.empty();
    container.addClass('moonkata-panel');

    const header = container.createDiv('moonkata-header');
    const titleRow = header.createDiv('moonkata-title-row');
    titleRow.createEl('h4', { text: t('viewTitle'), cls: 'moonkata-title' });

    const currentFilePath = this.plugin.activeTargetPath;
    const currentErrors = this.plugin.getVisibleErrorsForFile(currentFilePath);
    const pendingInNote = currentErrors.filter((e) => e.status === 'pending').length;

    const noteTitle = this.plugin.activeTargetTitle || t('noNoteOpen');
    header.createDiv({
      text: t('notePending', { title: noteTitle, count: pendingInNote }),
      cls: 'moonkata-meta',
    });

    // Primary action row
    const actions = header.createDiv('moonkata-actions');
    if (this.plugin.isChecking) {
      const stopBtn = actions.createEl('button', {
        text: t('stop', { label: this.plugin.progressLabel }),
        cls: 'moonkata-btn moonkata-btn-danger',
      });
      stopBtn.addEventListener('click', () => this.plugin.stopCheck());
    } else {
      const checkBtn = actions.createEl('button', {
        text: t('checkThisNote'),
        cls: 'moonkata-btn moonkata-btn-primary',
      });
      checkBtn.addEventListener('click', () => void this.plugin.runCheckOnTarget());

      const folderBtn = actions.createEl('button', {
        text: t('checkThisFolder'),
        cls: 'moonkata-btn',
      });
      folderBtn.addEventListener('click', () => void this.plugin.runCheckOnTargetFolder());

      const punctBtn = actions.createEl('button', {
        text: t('unifyPunctuation'),
        cls: `moonkata-btn ${this.showPunctuationBox ? 'moonkata-btn-primary' : ''}`,
      });
      punctBtn.addEventListener('click', () => {
        this.showPunctuationBox = !this.showPunctuationBox;
        this.render();
      });
    }

    const coffeeBtn = new ButtonComponent(
      actions.createEl('button', {
        cls: 'moonkata-icon-btn',
        attr: { 'aria-label': t('supportDeveloper') },
      }),
    );
    coffeeBtn.setIcon('coffee');
    coffeeBtn.setTooltip(t('supportDeveloper'));
    coffeeBtn.onClick(() => {
      window.open('https://buymeacoffee.com/moonju', '_blank');
    });

    const dictBtn = actions.createEl('button', {
          text: t('addExceptionDictionary'),
          cls: 'moonkata-btn',
          attr: { 'aria-label': t('addExceptionDictionary') },
        });
        dictBtn.addEventListener('click', () => void this.openExceptionDictionaryModal());

        if (this.activeTab === 'note' && pendingInNote > 0 && !this.plugin.isChecking) {
          const applyAllBtn = actions.createEl('button', {
        text: t('applyAll', { count: pendingInNote }),
        cls: 'moonkata-btn',
      });
      applyAllBtn.addEventListener('click', () => void this.plugin.applyAllVisible());
    }

    // Optional Punctuation Unification Box
    if (this.showPunctuationBox && !this.plugin.isChecking) {
      const punctPanel = header.createDiv('moonkata-punct-box');
      punctPanel.createDiv({ text: t('punctuationTitle'), cls: 'moonkata-punct-title' });

      const qRow = punctPanel.createDiv('moonkata-punct-row');
      qRow.createSpan({ text: t('dialogueQuotes') });
      const qSelect = qRow.createEl('select', { cls: 'moonkata-select' });
      const qOpts: Array<[QuoteTargetStyle, string]> = [
        ['curly', t('curlyQuotes', { pair: '“ ”' })],
        ['straight', t('straightQuotes', { pair: '"' })],
        ['keep', t('keepUnchanged')],
      ];
      for (const [val, label] of qOpts) {
        const opt = qSelect.createEl('option', { text: label });
        opt.value = val;
      }
      qSelect.value = this.plugin.settings.quoteTargetStyle;
      qSelect.addEventListener('change', () => {
        this.plugin.settings.quoteTargetStyle = qSelect.value as QuoteTargetStyle;
        void this.plugin.saveSettings();
      });

      const tRow = punctPanel.createDiv('moonkata-punct-row');
      tRow.createSpan({ text: t('thoughtQuotes') });
      const tSelect = tRow.createEl('select', { cls: 'moonkata-select' });
      const tOpts: Array<[QuoteTargetStyle, string]> = [
        ['curly', t('curlyQuotes', { pair: '‘ ’' })],
        ['straight', t('straightQuotes', { pair: "'" })],
        ['keep', t('keepUnchanged')],
      ];
      for (const [val, label] of tOpts) {
        const opt = tSelect.createEl('option', { text: label });
        opt.value = val;
      }
      tSelect.value = this.plugin.settings.thoughtQuoteTargetStyle;
      tSelect.addEventListener('change', () => {
        this.plugin.settings.thoughtQuoteTargetStyle = tSelect.value as QuoteTargetStyle;
        void this.plugin.saveSettings();
      });

      const eRow = punctPanel.createDiv('moonkata-punct-row');
      eRow.createSpan({ text: t('ellipsis') });
      const eSelect = eRow.createEl('select', { cls: 'moonkata-select' });
      const eOpts: Array<[EllipsisTargetStyle, string]> = [
        ['six-dots', t('sixDots')],
        ['single', t('singleEllipsis')],
        ['three-dots', t('threeDots')],
        ['keep', t('keepUnchanged')],
      ];
      for (const [val, label] of eOpts) {
        const opt = eSelect.createEl('option', { text: label });
        opt.value = val;
      }
      eSelect.value = this.plugin.settings.ellipsisTargetStyle;
      eSelect.addEventListener('change', () => {
        this.plugin.settings.ellipsisTargetStyle = eSelect.value as EllipsisTargetStyle;
        void this.plugin.saveSettings();
      });

      const runPunctBtn = punctPanel.createEl('button', {
        text: t('applyPunctuationToNote'),
        cls: 'moonkata-btn moonkata-btn-primary moonkata-btn-full',
      });
      runPunctBtn.addEventListener('click', () => void this.plugin.unifyPunctuationInActiveNote());
    }

    // Options row (exclude dialogue + inline underlines toggle)
    const optionsRow = header.createDiv('moonkata-options');
    const dialogueLabel = optionsRow.createEl('label', { cls: 'moonkata-checkbox-label' });
    const dialogueCheckbox = dialogueLabel.createEl('input', { type: 'checkbox' });
    dialogueCheckbox.checked = this.plugin.settings.excludeDialogue;
    dialogueCheckbox.addEventListener('change', () => {
      this.plugin.settings.excludeDialogue = dialogueCheckbox.checked;
      void this.plugin.saveSettings();
      this.plugin.refreshEditorUnderlines();
      this.render();
    });
    dialogueLabel.createSpan({ text: t('excludeDialogue') });

    const underlineLabel = optionsRow.createEl('label', { cls: 'moonkata-checkbox-label' });
    const underlineCheckbox = underlineLabel.createEl('input', { type: 'checkbox' });
    underlineCheckbox.checked = this.plugin.settings.showInlineUnderlines;
    underlineCheckbox.addEventListener('change', () => {
      this.plugin.settings.showInlineUnderlines = underlineCheckbox.checked;
      void this.plugin.saveSettings();
      this.plugin.refreshEditorUnderlines();
    });
    underlineLabel.createSpan({ text: t('inlineUnderlines') });

    const nativeLabel = optionsRow.createEl('label', { cls: 'moonkata-checkbox-label' });
    const nativeCheckbox = nativeLabel.createEl('input', { type: 'checkbox' });
    nativeCheckbox.checked = this.plugin.getNativeSpellcheckEnabled();
    nativeCheckbox.addEventListener('change', () => {
      void this.plugin.toggleNativeSpellcheck().then((ok) => {
        if (!ok) nativeCheckbox.checked = this.plugin.getNativeSpellcheckEnabled();
      });
    });
    nativeLabel.createSpan({ text: t('obsidianSpellcheck') });

    if (this.plugin.isChecking) {
      const progressWrap = header.createDiv('moonkata-progress');
      progressWrap.createDiv({
        text: t('checkingProgress', { label: this.plugin.progressLabel, percent: this.plugin.progressPercent }),
      });
      const track = progressWrap.createDiv('moonkata-progress-track');
      const fill = track.createDiv('moonkata-progress-fill');
      fill.setCssProps({ width: `${this.plugin.progressPercent}%` });
    }

    // Mode tabs when batch files exist (or anytime to view summary)
    const batchRecords = this.plugin.getBatchRecords();
    if (batchRecords.length > 0) {
      const modeTabs = header.createDiv('moonkata-filters');
      const noteTabBtn = modeTabs.createEl('button', {
        text: t('currentNoteCorrections'),
        cls: `moonkata-filter-btn ${this.activeTab === 'note' ? 'is-active' : ''}`,
      });
      noteTabBtn.addEventListener('click', () => {
        this.activeTab = 'note';
        this.render();
      });

      const summaryTabBtn = modeTabs.createEl('button', {
        text: t('summaryByChapter', { count: batchRecords.length }),
        cls: `moonkata-filter-btn ${this.activeTab === 'summary' ? 'is-active' : ''}`,
      });
      summaryTabBtn.addEventListener('click', () => {
        this.activeTab = 'summary';
        this.render();
      });
    }

    // Filter row for single-note error list
    if (this.activeTab === 'note') {
      const filters = header.createDiv('moonkata-filters');
      const tabDefs: Array<{ key: FilterTab; label: string }> = [
        { key: 'all', label: t('filterAll', { count: currentErrors.length }) },
        {
          key: 'spell',
          label: t('filterSpelling', { count: currentErrors.filter((e) => e.type === 'spell' || e.type === 'space_spell').length }),
        },
        { key: 'space', label: t('filterSpacing', { count: currentErrors.filter((e) => e.type === 'space').length }) },
        {
          key: 'doubt',
          label: t('filterContext', { count: currentErrors.filter((e) => e.type === 'doubt' || e.type === 'stat' || e.type === 'other').length }),
        },
      ];

      for (const tab of tabDefs) {
        const btn = filters.createEl('button', {
          text: tab.label,
          cls: `moonkata-filter-btn ${this.filter === tab.key ? 'is-active' : ''}`,
        });
        btn.addEventListener('click', () => {
          this.filter = tab.key;
          this.render();
        });
      }
    }

    const list = container.createDiv('moonkata-list');

    if (this.activeTab === 'summary' && batchRecords.length > 0) {
      this.renderBatchSummaryList(list, batchRecords);
      list.scrollTop = prevScrollTop;
      window.requestAnimationFrame(() => {
        list.scrollTop = prevScrollTop;
      });
      return;
    }

    const filtered = currentErrors.filter((err) => {
      if (this.filter === 'spell') return err.type === 'spell' || err.type === 'space_spell';
      if (this.filter === 'space') return err.type === 'space';
      if (this.filter === 'doubt') return err.type === 'doubt' || err.type === 'stat' || err.type === 'other';
      return true;
    });

    if (!this.plugin.hasCheckedOnce && !this.plugin.isChecking) {
      list.createDiv({
        text: t('selectNoteHint'),
        cls: 'moonkata-empty',
      });
      return;
    }

    if (this.plugin.hasCheckedOnce && !this.plugin.isChecking && filtered.length === 0) {
      list.createDiv({
        text: t('noErrorsToShow'),
        cls: 'moonkata-empty',
      });
      return;
    }

    for (const item of filtered) {
      const card = list.createDiv(`moonkata-card ${item.status !== 'pending' ? 'is-resolved' : ''}`);
      card.addEventListener('click', () => void this.plugin.focusErrorInEditor(item));

      const top = card.createDiv('moonkata-card-top');
      const leftMeta = top.createDiv();
      const typeCls =
        item.type === 'space'
          ? 'moonkata-type-space'
          : item.type === 'doubt' || item.type === 'stat' || item.type === 'other'
            ? 'moonkata-type-doubt'
            : 'moonkata-type-spell';

      leftMeta.createSpan({ text: getCategoryLabel(item.type), cls: typeCls });
      leftMeta.createSpan({ text: t('chunkLabel', { index: item.chunkIndex + 1 }) });
      if (item.inDialogue) {
        leftMeta.createSpan({ text: t('dialogueTag') });
      }

      top.createSpan({
        text:
          item.status === 'accepted' ? t('statusApplied') : item.status === 'ignored' ? t('statusIgnored') : t('statusNeedsReview'),
      });

      const diff = card.createDiv('moonkata-diff');
      diff.createSpan({ text: item.original, cls: 'moonkata-orig' });
      diff.createSpan({ text: '→' });
      diff.createSpan({ text: item.suggestion, cls: 'moonkata-sugg' });

      if (item.helps.length > 0) {
        card.createEl('p', { text: item.helps[0], cls: 'moonkata-help' });
      }

      const cardActions = card.createDiv('moonkata-card-actions');
      cardActions.addEventListener('click', (e: MouseEvent) => e.stopPropagation());

      const leftBtns = cardActions.createDiv('moonkata-card-btn-group');
      if (item.status === 'pending') {
        const acceptBtn = leftBtns.createEl('button', {
          text: t('applyFix'),
          cls: 'moonkata-btn moonkata-btn-primary',
        });
        acceptBtn.addEventListener('click', () => void this.plugin.applySingleError(item));

        const ignoreBtn = leftBtns.createEl('button', {
          text: t('ignore'),
          cls: 'moonkata-btn',
        });
        ignoreBtn.addEventListener('click', () => {
          item.status = 'ignored';
          this.plugin.refreshEditorUnderlines();
          this.render();
        });
      } else {
        leftBtns.createSpan({
          text: item.status === 'accepted' ? t('appliedToNote') : t('skipped'),
          cls: 'moonkata-meta moonkata-status-label',
        });
      }

      const dictBtns = cardActions.createDiv('moonkata-card-btn-group');
      const fileDictBtn = dictBtns.createEl('button', {
        text: t('fileException'),
        cls: 'moonkata-btn',
      });
      fileDictBtn.title = t('fileExceptionTitle');
      fileDictBtn.addEventListener('click', () =>
        void this.plugin.addFileDictionaryWord(item.filePath, item.original)
      );

      const globalDictBtn = dictBtns.createEl('button', {
        text: t('globalException'),
        cls: 'moonkata-btn',
      });
      globalDictBtn.title = t('globalExceptionTitle');
      globalDictBtn.addEventListener('click', () => void this.plugin.addGlobalDictionaryWord(item.original));
    }

    // Restore scroll position so applying a fix never jumps back to top
    list.scrollTop = prevScrollTop;
    window.requestAnimationFrame(() => {
      list.scrollTop = prevScrollTop;
    });
  }

  private renderBatchSummaryList(list: HTMLElement, records: FileCheckRecord[]): void {
    let totalErrors = 0;
    let totalPending = 0;
    let doneFiles = 0;

    for (const rec of records) {
      if (rec.status === 'done') doneFiles += 1;
      const visible = this.plugin.getVisibleErrorsForFile(rec.file.path);
      totalErrors += visible.length;
      totalPending += visible.filter((e) => e.status === 'pending').length;
    }

    const summaryHeader = list.createDiv('moonkata-summary-banner');
    summaryHeader.createDiv({
      text: t('summaryTotals', { total: records.length, done: doneFiles, errors: totalErrors, pending: totalPending }),
      cls: 'moonkata-meta',
    });

    for (const rec of records) {
      const visible = this.plugin.getVisibleErrorsForFile(rec.file.path);
      const pendingCount = visible.filter((e) => e.status === 'pending').length;
      const spellCount = visible.filter((e) => e.type === 'spell' || e.type === 'space_spell').length;
      const spaceCount = visible.filter((e) => e.type === 'space').length;
      const isCurrent = rec.file.path === this.plugin.activeTargetPath;

      const row = list.createDiv(`moonkata-card ${isCurrent ? 'is-selected-file' : ''}`);
      row.addEventListener('click', () => {
        void (async () => {
          await this.plugin.openFileAndFocusErrors(rec.file);
          this.activeTab = 'note';
          this.render();
        })();
      });

      const top = row.createDiv('moonkata-card-top');
      top.createSpan({ text: rec.title, cls: 'moonkata-summary-title' });

      const statusText =
        rec.status === 'checking'
          ? t('checking')
          : rec.status === 'pending'
            ? t('waiting')
            : rec.status === 'error'
              ? t('error')
              : pendingCount === 0
                ? t('doneZero')
                : t('pendingItems', { count: pendingCount });

      top.createSpan({
        text: statusText,
        cls: pendingCount > 0 ? 'moonkata-type-spell' : 'moonkata-meta',
      });

      if (rec.status === 'done') {
        row.createDiv({
          text: t('summaryCounts', { total: visible.length, spell: spellCount, space: spaceCount }),
          cls: 'moonkata-meta',
        });
      } else if (rec.status === 'error' && rec.errorMessage) {
        row.createDiv({
          text: rec.errorMessage,
          cls: 'moonkata-type-spell',
        });
      }
    }
  }
}

class MoonKataSettingTab extends PluginSettingTab {
  private plugin: MoonKataSpellerPlugin;

  constructor(app: App, plugin: MoonKataSpellerPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName(t('language'))
      .setDesc(t('languageDesc'))
      .addDropdown((dd) => {
        dd.addOption('auto', t('languageAuto'));
        dd.addOption('ko', '한국어');
        dd.addOption('en', 'English');
        dd.addOption('de', 'Deutsch');
        dd.addOption('ja', '日本語');
        dd.addOption('zh', '简体中文');
        dd.setValue(this.plugin.settings.language);
        dd.onChange(async (val) => {
          this.plugin.settings.language = val as LanguageSetting;
          await this.plugin.saveSettings();
          this.plugin.applyLanguage();
          this.display();
          this.plugin.refreshView();
          new Notice(t('languageChanged'));
        });
      });

    new Setting(containerEl)
      .setName(t('chunkSize'))
      .setDesc(t('chunkSizeDesc'))
      .addDropdown((dd) => {
        dd.addOption('650', t('chunkPrecise'));
        dd.addOption('950', t('chunkRecommended'));
        dd.addOption('1400', t('chunkFast'));
        dd.setValue(String(this.plugin.settings.chunkMaxChars));
        dd.onChange(async (val) => {
          this.plugin.settings.chunkMaxChars = Number(val);
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(t('inlineUnderlinesSetting'))
      .setDesc(t('inlineUnderlinesDesc'))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.showInlineUnderlines);
        toggle.onChange(async (val) => {
          this.plugin.settings.showInlineUnderlines = val;
          await this.plugin.saveSettings();
          this.plugin.refreshEditorUnderlines();
          this.plugin.refreshView();
        });
      });

    new Setting(containerEl)
      .setName(t('autoBackup'))
      .setDesc(t('autoBackupDesc'))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.autoBackupBeforeApplyAll);
        toggle.onChange(async (val) => {
          this.plugin.settings.autoBackupBeforeApplyAll = val;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(t('backupFolder'))
      .setDesc(t('backupFolderDesc'))
      .addText((text) => {
        text.setPlaceholder('글고침_백업');
        text.setValue(this.plugin.settings.backupFolder);
        text.onChange(async (val) => {
          this.plugin.settings.backupFolder = val.trim() || '글고침_백업';
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(t('excludeDialogueSetting'))
      .setDesc(t('excludeDialogueDesc'))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.excludeDialogue);
        toggle.onChange(async (val) => {
          this.plugin.settings.excludeDialogue = val;
          await this.plugin.saveSettings();
          this.plugin.refreshEditorUnderlines();
          this.plugin.refreshView();
        });
      });

    new Setting(containerEl)
      .setName(t('skipFrontmatter'))
      .setDesc(t('skipFrontmatterDesc'))
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.skipFrontmatter);
        toggle.onChange(async (val) => {
          this.plugin.settings.skipFrontmatter = val;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(t('globalDictionary'))
      .setDesc(t('globalDictionaryDesc'))
      .addTextArea((ta) => {
        ta.setPlaceholder('아르카디아\n마나석\n했슴다');
        ta.setValue(this.plugin.settings.customDictionary.join('\n'));
        ta.onChange(async (val) => {
          this.plugin.settings.customDictionary = val
            .split(/[\n,]/)
            .map((s) => cleanDictionaryWord(s))
            .filter(Boolean);
          await this.plugin.saveSettings();
          this.plugin.refreshEditorUnderlines();
          this.plugin.refreshView();
        });
      });

    new Setting(containerEl)
          .setName(t('externalChecker'))
          .setDesc(t('externalCheckerDesc'));

        new Setting(containerEl)
          .setName(t('support'))
      .setDesc(t('supportDesc'))
      .addButton((button) => {
        button
          .setButtonText('Buy me a coffee')
          .setCta()
          .onClick(() => window.open('https://buymeacoffee.com/moonju', '_blank'));
      });
  }
}

export default class MoonKataSpellerPlugin extends Plugin {
  settings: MoonKataSettings = { ...DEFAULT_SETTINGS };
  private dictionaryFileWords: Map<string, string[]> = new Map();
  errorsByFile: Map<string, SpellErrorItem[]> = new Map();
  batchRecords: Map<string, FileCheckRecord> = new Map();
  isChecking = false;
  hasCheckedOnce = false;
  progressLabel = '0/0';
  progressPercent = 0;
  activeTargetPath: string | null = null;
  activeTargetTitle = '';
  private abortRequested = false;

  async onload(): Promise<void> {
      await this.loadSettings();
          await this.refreshDictionaryFiles();

          this.registerEvent(
            this.app.vault.on('modify', (file) => this.handleDictionaryFileChange(file.path)),
          );
          this.registerEvent(
            this.app.vault.on('create', (file) => this.handleDictionaryFileChange(file.path)),
          );

          this.registerEditorExtension(spellerDecorationsField);
    this.registerView(VIEW_TYPE_SPELLER, (leaf) => new MoonKataSpellerView(leaf, this));

    this.addRibbonIcon('spell-check', t('ribbonCheck'), () => {
      void this.runCheckOnActiveNote();
    });

    this.addCommand({
      id: 'check-current-note',
      name: t('cmdCheckNote'),
      callback: () => this.runCheckOnActiveNote(),
    });

    this.addCommand({
      id: 'check-current-folder',
      name: t('cmdCheckFolder'),
      callback: () => this.runCheckOnActiveFolder(),
    });

    this.addCommand({
      id: 'check-selection',
      name: t('cmdCheckSelection'),
      editorCallback: (editor, view) => this.runCheckOnSelection(editor, view as MarkdownView),
    });

    this.addCommand({
      id: 'unify-punctuation',
      name: t('cmdUnifyPunctuation'),
      callback: () => this.unifyPunctuationInActiveNote(),
    });

    this.addCommand({
          id: 'open-speller-view',
          name: t('cmdOpenSidebar'),
          callback: () => this.activateView(),
        });

        this.addCommand({
          id: 'toggle-native-spellcheck',
          name: t('cmdToggleNative'),
          callback: () => {
            void this.toggleNativeSpellcheck();
          },
        });

    // Left sidebar file explorer context menu (single file or folder)
    this.registerEvent(
      this.app.workspace.on('file-menu', (menu: Menu, file: TAbstractFile) => {
        if (file instanceof TFile && file.extension === 'md') {
          menu.addItem((item) => {
            item
              .setTitle(t('menuShowInSidebar'))
              .setIcon('spell-check')
              .onClick(() => void this.showFileInSidebar(file));
          });
        } else if (file instanceof TFolder) {
          menu.addItem((item) => {
            item
              .setTitle(t('menuCheckFolder'))
              .setIcon('folder-check')
              .onClick(() => void this.checkFolderFiles(file));
          });
        }
      })
    );

    // Multi-file selection context menu in left sidebar
    this.registerEvent(
      this.app.workspace.on('files-menu', (menu: Menu, files: TAbstractFile[]) => {
        const mdFiles = files.filter((f): f is TFile => f instanceof TFile && f.extension === 'md');
        if (mdFiles.length > 0) {
          menu.addItem((item) => {
            item
              .setTitle(t('menuCheckFiles', { count: mdFiles.length }))
              .setIcon('spell-check')
              .onClick(() => void this.checkMultipleFiles(mdFiles));
          });
        }
      })
    );

    // Sync sidebar target & editor underlines when user switches between notes
    this.registerEvent(
      this.app.workspace.on('active-leaf-change', (leaf) => {
        if (leaf && leaf.view instanceof MarkdownView && leaf.view.file) {
          this.activeTargetPath = leaf.view.file.path;
          this.activeTargetTitle = leaf.view.file.basename;
          this.refreshEditorUnderlines();
          this.refreshView();
        }
      })
    );

    this.addSettingTab(new MoonKataSettingTab(this.app, this));
  }

  onunload(): void {
    // Clear editor decorations cleanly on unload
    const leaves = this.app.workspace.getLeavesOfType('markdown');
    for (const leaf of leaves) {
      if (leaf.view instanceof MarkdownView) {
        const cm = (leaf.view.editor as unknown as { cm?: EditorView }).cm;
        if (cm) {
          cm.dispatch({ effects: setSpellerDecorationsEffect.of([]) });
        }
      }
    }
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) as Partial<MoonKataSettings> | null;
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...(loaded ?? {}),
      customDictionary: Array.isArray(loaded?.customDictionary) ? loaded.customDictionary : [],
            perFileDictionary:
              loaded?.perFileDictionary && typeof loaded.perFileDictionary === 'object'
                ? loaded.perFileDictionary
                : {},
            perFileDictionaryFiles:
              loaded?.perFileDictionaryFiles && typeof loaded.perFileDictionaryFiles === 'object'
                ? loaded.perFileDictionaryFiles
                : {},
          };
    if (!['auto', 'ko', 'en', 'de', 'ja', 'zh'].includes(this.settings.language)) {
      this.settings.language = 'auto';
    }
    this.applyLanguage();
  }

  applyLanguage(): void {
    setLanguage(resolveLanguage(this.settings.language, moment.locale()));
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  async activateView(tab?: SidebarTab): Promise<MoonKataSpellerView | null> {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(VIEW_TYPE_SPELLER)[0] ?? null;

    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      if (leaf) {
        await leaf.setViewState({ type: VIEW_TYPE_SPELLER, active: true });
      }
    }

    if (leaf) {
      await workspace.revealLeaf(leaf);
      const view = leaf.view as MoonKataSpellerView;
      if (tab) view.setSidebarTab(tab);
      return view;
    }
    return null;
  }

  refreshView(): void {
      const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_SPELLER)[0];
      if (leaf && leaf.view instanceof MoonKataSpellerView) {
        leaf.view.render();
      }
    }

    getNativeSpellcheckEnabled(): boolean {
      const vault = this.app.vault as unknown as {
        config?: Record<string, unknown>;
        getConfig?: (key: string) => unknown;
      };
      const config = vault.config;
      const value =
        vault.getConfig?.('spellcheck') ??
        config?.spellcheck ??
        config?.spellCheck;
      return value !== false;
    }

    async setNativeSpellcheckEnabled(enabled: boolean): Promise<boolean> {
      const vault = this.app.vault as unknown as {
        setConfig?: (key: string, value: unknown) => unknown;
        config?: Record<string, unknown>;
      };

      try {
        if (typeof vault.setConfig === 'function') {
          const result = vault.setConfig('spellcheck', enabled);
          if (result && typeof (result as Promise<unknown>).then === 'function') {
                      await (result as Promise<unknown>);
                    }
        } else if (vault.config) {
          vault.config.spellcheck = enabled;
        } else {
          new Notice(t('nativeUnavailable'));
          return false;
        }
      } catch {
        new Notice(t('nativeChangeFailed'));
        return false;
      }

      await new Promise((resolve) => window.setTimeout(resolve, 100));
      const actual = this.getNativeSpellcheckEnabled();
      if (actual !== enabled) {
        new Notice(t('nativeChangeFailedCurrent', { state: actual ? t('on') : t('off') }));
        return false;
      }

      this.refreshEditorUnderlines();
      this.refreshView();
      new Notice(t('nativeState', { state: enabled ? t('on') : t('off') }));
      return true;
    }

    async toggleNativeSpellcheck(): Promise<boolean> {
      return this.setNativeSpellcheckEnabled(!this.getNativeSpellcheckEnabled());
    }

    private resolveTargetMarkdownView(): MarkdownView | null {
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (active) {
      if (active.file) {
        this.activeTargetPath = active.file.path;
        this.activeTargetTitle = active.file.basename;
      }
      return active;
    }

    const leaves = this.app.workspace.getLeavesOfType('markdown');
    if (this.activeTargetPath) {
      const matched = leaves.find(
        (l) => l.view instanceof MarkdownView && l.view.file?.path === this.activeTargetPath
      );
      if (matched) return matched.view as MarkdownView;
    }

    const first = leaves.find((l) => l.view instanceof MarkdownView);
    return first ? (first.view as MarkdownView) : null;
  }

  getVisibleErrorsForFile(filePath: string | null): SpellErrorItem[] {
      if (!filePath) return [];
      const list = this.errorsByFile.get(filePath) ?? [];
      const globalDict = new Set(this.settings.customDictionary.map((word) => cleanDictionaryWord(word)));
      const fileDict = new Set<string>();
      for (const word of this.settings.perFileDictionary[filePath] ?? []) {
        fileDict.add(cleanDictionaryWord(word));
      }
      for (const dictionaryPath of this.settings.perFileDictionaryFiles[filePath] ?? []) {
        for (const word of this.dictionaryFileWords.get(dictionaryPath) ?? []) {
          fileDict.add(word);
        }
      }

      const matchesDictionary = (text: string, dictionary: Set<string>): boolean =>
        Array.from(dictionary).some((word) => isDictionaryException(text, word));

      return list.filter((err) => {
        if (this.settings.excludeDialogue && err.inDialogue) return false;
        const core = stripOuterPunctuation(err.original);
        const candidates = [err.original.trim(), core].filter((text) => text.length > 0);
        return !candidates.some(
          (text) => matchesDictionary(text, globalDict) || matchesDictionary(text, fileDict),
        );
      });
    }

  getBatchRecords(): FileCheckRecord[] {
    return Array.from(this.batchRecords.values());
  }

  refreshEditorUnderlines(): void {
    const leaves = this.app.workspace.getLeavesOfType('markdown');
    for (const leaf of leaves) {
      if (!(leaf.view instanceof MarkdownView)) continue;
      const mdView = leaf.view;
      const filePath = mdView.file?.path;
      const cm = (mdView.editor as unknown as { cm?: EditorView }).cm;
      if (!cm) continue;

      if (!this.settings.showInlineUnderlines || !filePath) {
        cm.dispatch({ effects: setSpellerDecorationsEffect.of([]) });
        continue;
      }

      const pending = this.getVisibleErrorsForFile(filePath)
        .filter((e) => e.status === 'pending')
        .map((e) => ({ from: e.globalStart, to: e.globalEnd, type: e.type }));

      cm.dispatch({ effects: setSpellerDecorationsEffect.of(pending) });
    }
  }

  stopCheck(): void {
    this.abortRequested = true;
  }

  async checkSingleFile(file: TFile): Promise<void> {
    const leaf = this.findOrCreateLeafForFile(file);
    await leaf.openFile(file);
    this.activeTargetPath = file.path;
    this.activeTargetTitle = file.basename;
    this.batchRecords.clear();
    await this.runCheckOnActiveNote();
  }

  async showFileInSidebar(file: TFile): Promise<void> {
    this.activeTargetPath = file.path;
    this.activeTargetTitle = file.basename;
    await this.activateView('note');
    this.refreshEditorUnderlines();
    this.refreshView();
  }

  async checkFolderFiles(folder: TFolder): Promise<void> {
    const backupPrefix = (this.settings.backupFolder || '글고침_백업').replace(/^\/+|\/+$/g, '');
    const mdFiles: TFile[] = [];

    const collect = (dir: TFolder) => {
      const sorted = [...dir.children].sort((a, b) =>
        a.name.localeCompare(b.name, 'ko', { numeric: true, sensitivity: 'base' })
      );
      for (const child of sorted) {
        if (child instanceof TFile && child.extension === 'md') {
          if (!child.path.startsWith(backupPrefix + '/')) {
            mdFiles.push(child);
          }
        } else if (child instanceof TFolder) {
          if (child.path !== backupPrefix && !child.path.startsWith(backupPrefix + '/')) {
            collect(child);
          }
        }
      }
    };

    collect(folder);
    if (mdFiles.length === 0) {
      new Notice(t('noMarkdownInFolder'));
      return;
    }

    await this.checkMultipleFiles(mdFiles);
  }

  async runCheckOnActiveFolder(): Promise<void> {
    const mdView = this.resolveTargetMarkdownView();
    if (!mdView || !mdView.file?.parent) {
      new Notice(t('folderNotFoundOpen'));
      return;
    }
    await this.checkFolderFiles(mdView.file.parent);
  }

  async checkMultipleFiles(files: TFile[]): Promise<void> {
    if (this.isChecking) {
      new Notice(t('alreadyChecking'));
      return;
    }

    const sortedFiles = [...files].sort((a, b) =>
      a.name.localeCompare(b.name, 'ko', { numeric: true, sensitivity: 'base' })
    );

    this.isChecking = true;
    this.hasCheckedOnce = true;
    this.abortRequested = false;
    this.batchRecords.clear();

    for (const f of sortedFiles) {
      this.batchRecords.set(f.path, {
        file: f,
        title: f.basename,
        errors: [],
        status: 'pending',
      });
    }

    const view = await this.activateView('summary');
    view?.render();

    try {
      for (let i = 0; i < sortedFiles.length; i++) {
        if (this.abortRequested) break;
        const file = sortedFiles[i];
        if (!file) continue;
        const record = this.batchRecords.get(file.path);
        if (record) record.status = 'checking';
        this.progressLabel = t('progressChapter', { current: i + 1, total: sortedFiles.length });
        this.progressPercent = Math.round(((i + 1) / sortedFiles.length) * 100);
        this.refreshView();

        try {
          const content = await this.app.vault.cachedRead(file);
          const startOffset = this.settings.skipFrontmatter ? getFrontmatterEndOffset(content) : 0;
          const errors = await this.spellcheckDocumentText(
            file.path,
            content,
            startOffset,
            content.length,
            (doneChunks, totalChunks) => {
              this.progressLabel = t('progressChapterChunks', { current: i + 1, total: sortedFiles.length, done: doneChunks, chunks: totalChunks });
              this.refreshView();
            }
          );

          this.errorsByFile.set(file.path, errors);
          if (record) {
            record.errors = errors;
            record.status = 'done';
          }
          if (this.activeTargetPath === file.path) {
            this.refreshEditorUnderlines();
          }
        } catch (err) {
          if (record) {
            record.status = 'error';
            record.errorMessage = err instanceof Error ? err.message : t('checkFailed');
          }
        }
        this.refreshView();
      }

      if (!this.abortRequested) {
        new Notice(t('folderCheckComplete', { count: sortedFiles.length }));
      }
    } finally {
      this.isChecking = false;
      this.refreshEditorUnderlines();
      this.refreshView();
    }
  }

  async openFileAndFocusErrors(file: TFile): Promise<void> {
    const leaf = this.findOrCreateLeafForFile(file);
    await leaf.openFile(file);
    this.activeTargetPath = file.path;
    this.activeTargetTitle = file.basename;
    this.refreshEditorUnderlines();
    this.refreshView();
  }

  private findOrCreateLeafForFile(file: TFile): WorkspaceLeaf {
    const existing = this.app.workspace
      .getLeavesOfType('markdown')
      .find((l) => l.view instanceof MarkdownView && l.view.file?.path === file.path);
    if (existing) return existing;
    return this.app.workspace.getLeaf(false);
  }

  private async checkMarkdownView(mdView: MarkdownView): Promise<void> {
    if (!mdView.file) return;
    const fullText = mdView.editor.getValue();
    const startOffset = this.settings.skipFrontmatter ? getFrontmatterEndOffset(fullText) : 0;
    await this.executeSingleCheck(mdView.file, fullText, startOffset, fullText.length);
  }

  async runCheckOnActiveNote(): Promise<void> {
      await this.refreshDictionaryFiles();
      const mdView = this.resolveTargetMarkdownView();
    if (!mdView?.file) {
      new Notice(t('openNoteToCheck'));
      return;
    }
    await this.checkMarkdownView(mdView);
  }

  async runCheckOnTarget(): Promise<void> {
      await this.refreshDictionaryFiles();
      const openView = this.findMarkdownViewForTarget();
    if (openView) {
      await this.checkMarkdownView(openView);
      return;
    }

    const file = this.app.vault.getAbstractFileByPath(this.activeTargetPath ?? '');
    if (!(file instanceof TFile)) {
      new Notice(t('targetNoteNotFound'));
      return;
    }
    const content = await this.app.vault.read(file);
    const startOffset = this.settings.skipFrontmatter ? getFrontmatterEndOffset(content) : 0;
    await this.executeSingleCheck(file, content, startOffset, content.length);
  }

  async runCheckOnTargetFolder(): Promise<void> {
      await this.refreshDictionaryFiles();
      const file = this.app.vault.getAbstractFileByPath(this.activeTargetPath ?? '');
    if (!(file instanceof TFile) || !file.parent) {
      new Notice(t('targetFolderNotFound'));
      return;
    }
    await this.checkFolderFiles(file.parent);
  }

  private findMarkdownViewForTarget(): MarkdownView | null {
    return (
      this.app.workspace.getLeavesOfType('markdown')
        .map((leaf) => leaf.view)
        .find(
          (view): view is MarkdownView =>
            view instanceof MarkdownView && view.file?.path === this.activeTargetPath,
        ) ?? null
    );
  }

  async runCheckOnSelection(editor: Editor, view: MarkdownView): Promise<void> {
      await this.refreshDictionaryFiles();
      if (!view.file) return;
    if (!editor.somethingSelected()) {
      await this.runCheckOnActiveNote();
      return;
    }
    const fullText = editor.getValue();
    const fromOffset = editor.posToOffset(editor.getCursor('from'));
    const toOffset = editor.posToOffset(editor.getCursor('to'));
    await this.executeSingleCheck(
      view.file,
      fullText,
      Math.min(fromOffset, toOffset),
      Math.max(fromOffset, toOffset)
    );
  }

  private async executeSingleCheck(
    file: TFile,
    fullText: string,
    startOffset: number,
    endOffset: number
  ): Promise<void> {
    if (this.isChecking) {
      new Notice(t('alreadyChecking'));
      return;
    }

    this.activeTargetPath = file.path;
    this.activeTargetTitle = file.basename;
    this.isChecking = true;
    this.hasCheckedOnce = true;
    this.abortRequested = false;
    this.errorsByFile.set(file.path, []);
    this.progressLabel = '0/0';
    this.progressPercent = 0;

    await this.activateView('note');
    this.refreshEditorUnderlines();
    this.refreshView();

    try {
      const found = await this.spellcheckDocumentText(
        file.path,
        fullText,
        startOffset,
        endOffset,
        (done, total, partialErrors) => {
          this.progressLabel = t('progressChunks', { done, total });
          this.progressPercent = total > 0 ? Math.round((done / total) * 100) : 0;
          this.errorsByFile.set(file.path, [...partialErrors]);
          this.refreshEditorUnderlines();
          this.refreshView();
        }
      );

      this.errorsByFile.set(file.path, found);
      if (!this.abortRequested) {
        new Notice(t('checkComplete', { count: this.getVisibleErrorsForFile(file.path).length }));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('unknownError');
      new Notice(t('checkError', { message: msg }));
    } finally {
      this.isChecking = false;
      this.refreshEditorUnderlines();
      this.refreshView();
    }
  }

  private async spellcheckDocumentText(
    filePath: string,
    fullText: string,
    startOffset: number,
    endOffset: number,
    onProgress?: (done: number, total: number, errorsSoFar: SpellErrorItem[]) => void
  ): Promise<SpellErrorItem[]> {
    const targetSlice = fullText.slice(0, endOffset);
    const chunks = splitTextIntoChunks(targetSlice, startOffset, this.settings.chunkMaxChars, 260);
    if (chunks.length === 0) return [];

    const isInsideDialogue = buildDialogueChecker(fullText);
    const isInsideWikilink = buildRangeChecker(fullText, [
      ['[[', ']]'],
      ['`', '`'],
    ]);

    const accumulated: SpellErrorItem[] = [];

    for (let i = 0; i < chunks.length; i++) {
      if (this.abortRequested) break;

      const chunk = chunks[i];
      if (!chunk) continue;
      if (!chunk.text.trim()) {
        onProgress?.(i + 1, chunks.length, accumulated);
        continue;
      }

      const res = await requestUrl({
        url: DAUM_SPELLCHECK_URL,
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: DAUM_SPELLCHECK_URL,
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        },
        body: `sentence=${encodeURIComponent(chunk.text)}`,
      });

      if (res.status < 200 || res.status >= 300) {
        throw new Error(`HTTP ${res.status}`);
      }

      const parsed = parseDaumHtml(res.text, chunk.text);
      parsed.forEach((p, idx) => {
        const globalStart = chunk.startOffset + p.localStart;
        const globalEnd = chunk.startOffset + p.localEnd;
        if (isInsideWikilink(globalStart)) return;

        accumulated.push({
          id: `c${chunk.index}_e${idx}_${globalStart}`,
          filePath,
          chunkIndex: chunk.index,
          globalStart,
          globalEnd,
          type: p.type,
          original: p.original,
          suggestion: p.suggestion,
          helps: p.helps,
          inDialogue: isInsideDialogue(globalStart),
          status: 'pending',
        });
      });

      onProgress?.(i + 1, chunks.length, accumulated);

      if (i < chunks.length - 1 && !this.abortRequested) {
        await new Promise((r) => window.setTimeout(r, 140));
      }
    }

    return accumulated;
  }

  private async backupNoteBeforeBulkEdit(file: TFile, content: string): Promise<string | null> {
    if (!this.settings.autoBackupBeforeApplyAll) return null;

    const folder = (this.settings.backupFolder || '글고침_백업').replace(/^\/+|\/+$/g, '');
    try {
      const exists = await this.app.vault.adapter.exists(folder);
      if (!exists) {
        await this.app.vault.createFolder(folder);
      }

      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(
        now.getHours()
      )}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
      const safeTitle = file.basename.replace(/[\\/:*?"<>|]/g, '_');
      const backupPath = `${folder}/${stamp}_${safeTitle}.md`;

      await this.app.vault.create(backupPath, content);
      return backupPath;
    } catch (err) {
      console.error('MoonKata backup failed:', err);
      return null;
    }
  }

  private async getMarkdownViewForFile(filePath: string): Promise<MarkdownView | null> {
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (active?.file?.path === filePath) return active;

    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (!(file instanceof TFile)) return null;

    const leaf = this.app.workspace.getLeavesOfType('markdown').find(
      (l) => l.view instanceof MarkdownView && l.view.file?.path === filePath
    );
    if (leaf) {
      await this.app.workspace.revealLeaf(leaf);
      return leaf.view as MarkdownView;
    }

    await this.app.workspace.openLinkText(filePath, '', false);
    const opened = this.app.workspace.getActiveViewOfType(MarkdownView);
    return opened?.file?.path === filePath ? opened : null;
  }

  async focusErrorInEditor(item: SpellErrorItem): Promise<void> {
    const mdView = await this.getMarkdownViewForFile(item.filePath);
    if (!mdView) {
      new Notice(t('noteNotOpen'));
      return;
    }

    const editor = mdView.editor;
    const fromPos = editor.offsetToPos(item.globalStart);
    const toPos = editor.offsetToPos(item.globalEnd);
    editor.setSelection(fromPos, toPos);
    editor.scrollIntoView({ from: fromPos, to: toPos }, true);
  }

  async applySingleError(item: SpellErrorItem): Promise<void> {
    const mdView = await this.getMarkdownViewForFile(item.filePath);
    if (!mdView) {
      new Notice(t('noteNotOpen'));
      return;
    }

    const editor = mdView.editor;
    const fromPos = editor.offsetToPos(item.globalStart);
    const toPos = editor.offsetToPos(item.globalEnd);
    const currentSlice = editor.getRange(fromPos, toPos);

    if (currentSlice !== item.original) {
      new Notice(t('sentenceChanged'));
      return;
    }

    editor.replaceRange(item.suggestion, fromPos, toPos);
    const delta = item.suggestion.length - (item.globalEnd - item.globalStart);
    const oldEnd = item.globalEnd;

    item.status = 'accepted';
    item.globalEnd = item.globalStart + item.suggestion.length;

    const list = this.errorsByFile.get(item.filePath) ?? [];
    if (delta !== 0) {
      for (const other of list) {
        if (other.id !== item.id && other.globalStart >= oldEnd) {
          other.globalStart += delta;
          other.globalEnd += delta;
        }
      }
    }

    this.refreshEditorUnderlines();
    this.refreshView();
    await this.focusErrorInEditor(item);
    new Notice(t('appliedToNote'));
  }

  async applyAllVisible(): Promise<void> {
    const mdView = this.resolveTargetMarkdownView();
    if (!mdView || !mdView.file) {
      new Notice(t('targetNoteNotFound'));
      return;
    }

    const file = mdView.file;
    const editor = mdView.editor;
    const targets = this.getVisibleErrorsForFile(file.path)
      .filter((e) => e.status === 'pending')
      .sort((a, b) => b.globalStart - a.globalStart);

    if (targets.length === 0) return;

    const changes: Array<{
      from: { line: number; ch: number };
      to: { line: number; ch: number };
      text: string;
    }> = [];
    const appliedItems: SpellErrorItem[] = [];

    for (const item of targets) {
      const from = editor.offsetToPos(item.globalStart);
      const to = editor.offsetToPos(item.globalEnd);
      if (editor.getRange(from, to) === item.original) {
        changes.push({ from, to, text: item.suggestion });
        appliedItems.push(item);
      }
    }

    if (changes.length === 0) {
      new Notice(t('nothingToApply'));
      return;
    }

    const backupPath = await this.backupNoteBeforeBulkEdit(file, editor.getValue());

    editor.transaction({ changes });

    const sortedAsc = [...appliedItems].sort((a, b) => a.globalStart - b.globalStart);
    let cumulativeDelta = 0;
    for (const item of sortedAsc) {
      const oldLen = item.globalEnd - item.globalStart;
      const newLen = item.suggestion.length;
      item.globalStart += cumulativeDelta;
      item.globalEnd = item.globalStart + newLen;
      item.status = 'accepted';
      cumulativeDelta += newLen - oldLen;
    }

    new Notice(
      backupPath
        ? t('appliedWithBackup', { path: backupPath, count: appliedItems.length })
        : t('applied', { count: appliedItems.length })
    );
    this.refreshEditorUnderlines();
    this.refreshView();
  }

  async unifyPunctuationInActiveNote(): Promise<void> {
    const mdView = this.resolveTargetMarkdownView();
    if (!mdView || !mdView.file) {
      new Notice(t('openNoteForPunctuation'));
      return;
    }

    const { quoteTargetStyle, thoughtQuoteTargetStyle, ellipsisTargetStyle, skipFrontmatter } = this.settings;
    if (quoteTargetStyle === 'keep' && thoughtQuoteTargetStyle === 'keep' && ellipsisTargetStyle === 'keep') {
      new Notice(t('choosePunctuationOption'));
      return;
    }

    const editor = mdView.editor;
    const original = editor.getValue();
    const unified = unifyPunctuationInDocument(
      original,
      skipFrontmatter,
      quoteTargetStyle,
      thoughtQuoteTargetStyle,
      ellipsisTargetStyle
    );

    if (unified.changes === 0 || unified.text === original) {
      new Notice(t('noPunctuationChanges'));
      return;
    }

    const backupPath = await this.backupNoteBeforeBulkEdit(mdView.file, original);
    const fullEnd = editor.offsetToPos(original.length);
    editor.transaction({
      changes: [{ from: { line: 0, ch: 0 }, to: fullEnd, text: unified.text }],
    });

    // Offsets may shift after punctuation normalization, clear stale note errors
    this.errorsByFile.delete(mdView.file.path);
    this.refreshEditorUnderlines();
    this.refreshView();

    new Notice(
      backupPath
        ? t('punctuationUnifiedWithBackup', { count: unified.changes })
        : t('punctuationUnified', { count: unified.changes })
    );
  }

  private isConnectedDictionaryFile(path: string): boolean {
    return Object.values(this.settings.perFileDictionaryFiles).some((list) => list.includes(path));
  }

  private handleDictionaryFileChange(path: string): void {
    if (!this.isConnectedDictionaryFile(path)) return;
    void this.refreshDictionaryFiles().then(() => {
      this.refreshEditorUnderlines();
      this.refreshView();
    });
  }

  async refreshDictionaryFiles(): Promise<void> {
    const paths = new Set<string>();
    for (const list of Object.values(this.settings.perFileDictionaryFiles)) {
      for (const path of list) paths.add(path);
    }

    for (const path of paths) {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) {
        this.dictionaryFileWords.delete(path);
        continue;
      }
      try {
              const text = await this.app.vault.read(file);
              const words = file.extension.toLowerCase() === 'md'
                ? parseMarkdownDictionaryWords(text)
                : parseDictionaryWords(text);
              this.dictionaryFileWords.set(path, words);
            } catch (error) {
        this.dictionaryFileWords.delete(path);
        console.error('MoonKata: failed to read exception dictionary file:', path, error);
      }
    }
  }

  async addExceptionDictionaryFile(notePath: string | null, dictionaryPath: string): Promise<void> {
    if (!notePath) {
      new Notice(t('openNoteForDictionary'));
      return;
    }
    const file = this.app.vault.getAbstractFileByPath(dictionaryPath);
    if (!(file instanceof TFile)) {
      new Notice(t('dictionaryFileNotFound'));
      return;
    }
    const list = this.settings.perFileDictionaryFiles[notePath] ?? [];
    if (list.includes(dictionaryPath)) {
      new Notice(t('alreadyConnectedDictionary'));
      return;
    }
    this.settings.perFileDictionaryFiles[notePath] = [...list, dictionaryPath];
    await this.saveSettings();
    await this.refreshDictionaryFiles();
    this.refreshEditorUnderlines();
    this.refreshView();
    new Notice(t('dictionaryConnected', { name: file.name }));
  }

  async addGlobalDictionaryWord(word: string): Promise<void> {
      const cleaned = cleanDictionaryWord(word) || word.trim();
    if (!cleaned) return;
    if (!this.settings.customDictionary.includes(cleaned)) {
      this.settings.customDictionary.push(cleaned);
      await this.saveSettings();
      new Notice(t('addedGlobalException', { word: cleaned }));
    }
    this.refreshEditorUnderlines();
    this.refreshView();
  }

  async addFileDictionaryWord(filePath: string, word: string): Promise<void> {
      const cleaned = cleanDictionaryWord(word) || word.trim();
    if (!cleaned || !filePath) return;
    const list = this.settings.perFileDictionary[filePath] ?? [];
    if (!list.includes(cleaned)) {
      this.settings.perFileDictionary[filePath] = [...list, cleaned];
      await this.saveSettings();
      new Notice(t('addedFileException', { word: cleaned }));
    }
    this.refreshEditorUnderlines();
    this.refreshView();
  }
}
