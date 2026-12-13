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
  normalizePath,
  requestUrl,
} from 'obsidian';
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
      return '맞춤법';
    case 'space':
      return '띄어쓰기';
    case 'space_spell':
      return '맞춤법·띄어쓰기';
    case 'doubt':
      return '문맥·의심';
    case 'stat':
      return '통계적 교정';
    default:
      return '표기 점검';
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
    this.titleEl.setText('예외 사전 추가');
    const content = this.contentEl.createDiv();
    content.createEl('p', { text: '현재 노트에 연결할 예외 사전 파일을 선택하거나 새로 만들어 주세요.' });

    const buttons = content.createDiv({ cls: 'modal-button-container' });
    new ButtonComponent(buttons).setButtonText('파일 불러오기').setCta().onClick(() => {
      this.close();
      new ExceptionDictionaryPickerModal(this.app, this.onChoose).open();
    });
    new ButtonComponent(buttons).setButtonText('새로 만들기').onClick(() => {
      this.close();
      new CreateExceptionDictionaryModal(this.app, this.defaults, this.onChoose).open();
    });
    new ButtonComponent(buttons).setButtonText('취소').onClick(() => this.close());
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
    this.titleEl.setText('예외 사전 불러오기');
    const content = this.contentEl.createDiv();
    const files = this.app.vault.getFiles()
          .filter((file) => /\.(md|txt|csv|json)$/i.test(file.path))
          .sort((a, b) => a.path.localeCompare(b.path));

        if (files.length === 0) {
          content.createEl('p', { text: '사용할 수 있는 .md, .txt, .csv, .json 파일이 없습니다.' });
    } else {
      content.createEl('p', { text: '연결할 파일을 선택하세요.' });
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
      .setButtonText('취소')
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
    this.titleEl.setText('예외 사전 새로 만들기');
    const content = this.contentEl.createDiv();
    content.createEl('p', { text: '새 예외 사전(.md) 파일을 만들고 현재 노트에 연결합니다.' });

        content.createEl('label', { text: '파일 이름', cls: 'moonkata-modal-label' });
            const input = content.createEl('input', {
              type: 'text',
              cls: 'moonkata-modal-input',
              placeholder: '예외사전.md',
            });
            input.value = this.defaults.name;

            const buttons = content.createDiv({ cls: 'modal-button-container' });
            new ButtonComponent(buttons).setButtonText('만들기').setCta().onClick(() => {
              let name = input.value.trim();
              if (!name) {
                new Notice('파일 이름을 입력해 주세요.');
                return;
              }
              if (!/\.(md|txt|csv|json)$/i.test(name)) name = `${name}.md`;
              const path = normalizePath(this.defaults.folder ? `${this.defaults.folder}/${name}` : name);
              if (this.app.vault.getAbstractFileByPath(path)) {
                new Notice('같은 이름의 파일이 이미 있습니다.');
                return;
              }
              void this.app.vault.create(path, '# 예외 사전\n\n<!-- 한 줄에 단어 하나씩 적으세요. -->\n').then(() => {
                this.close();
                this.onCreated(path);
                void this.app.workspace.openLinkText(path, '', true);
              }).catch((error) => {
                console.error('MoonKata 예외 사전 파일 생성 실패:', error);
                new Notice('예외 사전 파일을 만들지 못했습니다.');
              });
            });
            new ButtonComponent(buttons).setButtonText('취소').onClick(() => this.close());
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
    return '글고침 맞춤법 검사';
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
      const base = this.plugin.activeTargetTitle || '노트';
      return { folder, name: `예외사전_${base}.md` };
    }

    private async openExceptionDictionaryModal(): Promise<void> {
      if (!this.plugin.activeTargetPath) {
        new Notice('예외 사전을 연결할 노트를 먼저 열어 주세요.');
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
        new Notice('예외 사전 파일을 찾을 수 없습니다.');
        return;
      }
      await this.plugin.app.workspace.openLinkText(path, '', true);
    }

    private async openCombinedExceptionDictionary(paths: string[]): Promise<void> {
      const firstPath = paths[0];
      if (!firstPath) return;
      const first = this.plugin.app.vault.getAbstractFileByPath(firstPath);
      const folder = first instanceof TFile ? first.parent?.path ?? '' : '';
      const base = this.plugin.activeTargetTitle || '노트';
      const name = `예외사전_통합_${base}.md`;
      const combinedPath = normalizePath(folder ? `${folder}/${name}` : name);
      const sections: string[] = ['# 예외 사전 통합 목록', ''];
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
        new Notice(`찾을 수 없는 예외 사전 ${missing}개는 목록에서 제외했습니다.`);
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
    titleRow.createEl('h4', { text: '글고침 맞춤법 검사', cls: 'moonkata-title' });

    const currentFilePath = this.plugin.activeTargetPath;
    const currentErrors = this.plugin.getVisibleErrorsForFile(currentFilePath);
    const pendingInNote = currentErrors.filter((e) => e.status === 'pending').length;

    const noteTitle = this.plugin.activeTargetTitle || '열린 노트 없음';
    header.createDiv({
      text: `${noteTitle} · 대기 ${pendingInNote}건`,
      cls: 'moonkata-meta',
    });

    // Primary action row
    const actions = header.createDiv('moonkata-actions');
    if (this.plugin.isChecking) {
      const stopBtn = actions.createEl('button', {
        text: `중지 (${this.plugin.progressLabel})`,
        cls: 'moonkata-btn moonkata-btn-danger',
      });
      stopBtn.addEventListener('click', () => this.plugin.stopCheck());
    } else {
      const checkBtn = actions.createEl('button', {
        text: '이 노트 검사',
        cls: 'moonkata-btn moonkata-btn-primary',
      });
      checkBtn.addEventListener('click', () => void this.plugin.runCheckOnTarget());

      const folderBtn = actions.createEl('button', {
        text: '이 폴더 전체',
        cls: 'moonkata-btn',
      });
      folderBtn.addEventListener('click', () => void this.plugin.runCheckOnTargetFolder());

      const punctBtn = actions.createEl('button', {
        text: '문장부호 통일',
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
        attr: { 'aria-label': '개발자 후원하기' },
      }),
    );
    coffeeBtn.setIcon('coffee');
    coffeeBtn.setTooltip('개발자 후원하기');
    coffeeBtn.onClick(() => {
      window.open('https://buymeacoffee.com/moonju', '_blank');
    });

    const dictBtn = actions.createEl('button', {
          text: '예외 사전 추가',
          cls: 'moonkata-btn',
          attr: { 'aria-label': '예외 사전 추가' },
        });
        dictBtn.addEventListener('click', () => void this.openExceptionDictionaryModal());

        if (this.activeTab === 'note' && pendingInNote > 0 && !this.plugin.isChecking) {
          const applyAllBtn = actions.createEl('button', {
        text: `모두 적용 (${pendingInNote})`,
        cls: 'moonkata-btn',
      });
      applyAllBtn.addEventListener('click', () => void this.plugin.applyAllVisible());
    }

    // Optional Punctuation Unification Box
    if (this.showPunctuationBox && !this.plugin.isChecking) {
      const punctPanel = header.createDiv('moonkata-punct-box');
      punctPanel.createDiv({ text: '문장부호 일괄 통일 (옵션)', cls: 'moonkata-punct-title' });

      const qRow = punctPanel.createDiv('moonkata-punct-row');
      qRow.createSpan({ text: '대화 큰따옴표' });
      const qSelect = qRow.createEl('select', { cls: 'moonkata-select' });
      const qOpts: Array<[QuoteTargetStyle, string]> = [
        ['curly', '둥근 따옴표 (“ ”)'],
        ['straight', '직선 따옴표 (")'],
        ['keep', '변경 안 함'],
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
      tRow.createSpan({ text: '생각 작은따옴표' });
      const tSelect = tRow.createEl('select', { cls: 'moonkata-select' });
      const tOpts: Array<[QuoteTargetStyle, string]> = [
        ['curly', '둥근 따옴표 (‘ ’)'],
        ['straight', "직선 따옴표 (')"],
        ['keep', '변경 안 함'],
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
      eRow.createSpan({ text: '말줄임표' });
      const eSelect = eRow.createEl('select', { cls: 'moonkata-select' });
      const eOpts: Array<[EllipsisTargetStyle, string]> = [
        ['six-dots', '여섯 점 (……)'],
        ['single', '한 글자 (…)'],
        ['three-dots', '마침표 3개 (...)'],
        ['keep', '변경 안 함'],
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
        text: '현재 노트에 문장부호 통일 적용',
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
    dialogueLabel.createSpan({ text: '대화문 제외' });

    const underlineLabel = optionsRow.createEl('label', { cls: 'moonkata-checkbox-label' });
    const underlineCheckbox = underlineLabel.createEl('input', { type: 'checkbox' });
    underlineCheckbox.checked = this.plugin.settings.showInlineUnderlines;
    underlineCheckbox.addEventListener('change', () => {
      this.plugin.settings.showInlineUnderlines = underlineCheckbox.checked;
      void this.plugin.saveSettings();
      this.plugin.refreshEditorUnderlines();
    });
    underlineLabel.createSpan({ text: '본문 밑줄' });

    const nativeLabel = optionsRow.createEl('label', { cls: 'moonkata-checkbox-label' });
    const nativeCheckbox = nativeLabel.createEl('input', { type: 'checkbox' });
    nativeCheckbox.checked = this.plugin.getNativeSpellcheckEnabled();
    nativeCheckbox.addEventListener('change', () => {
      void this.plugin.toggleNativeSpellcheck().then((ok) => {
        if (!ok) nativeCheckbox.checked = this.plugin.getNativeSpellcheckEnabled();
      });
    });
    nativeLabel.createSpan({ text: 'Obsidian 맞춤법' });

    if (this.plugin.isChecking) {
      const progressWrap = header.createDiv('moonkata-progress');
      progressWrap.createDiv({
        text: `검사 진행 중 (${this.plugin.progressLabel} · ${this.plugin.progressPercent}%)`,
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
        text: '현재 노트 교정',
        cls: `moonkata-filter-btn ${this.activeTab === 'note' ? 'is-active' : ''}`,
      });
      noteTabBtn.addEventListener('click', () => {
        this.activeTab = 'note';
        this.render();
      });

      const summaryTabBtn = modeTabs.createEl('button', {
        text: `화수별 요약 (${batchRecords.length})`,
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
        { key: 'all', label: `전체 ${currentErrors.length}` },
        {
          key: 'spell',
          label: `맞춤법 ${currentErrors.filter((e) => e.type === 'spell' || e.type === 'space_spell').length}`,
        },
        { key: 'space', label: `띄어쓰기 ${currentErrors.filter((e) => e.type === 'space').length}` },
        {
          key: 'doubt',
          label: `문맥 ${currentErrors.filter((e) => e.type === 'doubt' || e.type === 'stat' || e.type === 'other').length}`,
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
        text: '대상 노트를 선택한 뒤 [이 노트 검사]를 누르거나, 왼쪽 파일 탐색기에서 폴더를 우클릭해 일괄 검사를 실행하세요.',
        cls: 'moonkata-empty',
      });
      return;
    }

    if (this.plugin.hasCheckedOnce && !this.plugin.isChecking && filtered.length === 0) {
      list.createDiv({
        text: '표시할 맞춤법 오류가 없습니다.',
        cls: 'moonkata-empty',
      });
      return;
    }

    for (const item of filtered) {
      const card = list.createDiv(`moonkata-card ${item.status !== 'pending' ? 'is-resolved' : ''}`);
      card.addEventListener('click', () => this.plugin.focusErrorInEditor(item));

      const top = card.createDiv('moonkata-card-top');
      const leftMeta = top.createDiv();
      const typeCls =
        item.type === 'space'
          ? 'moonkata-type-space'
          : item.type === 'doubt' || item.type === 'stat' || item.type === 'other'
            ? 'moonkata-type-doubt'
            : 'moonkata-type-spell';

      leftMeta.createSpan({ text: getCategoryLabel(item.type), cls: typeCls });
      leftMeta.createSpan({ text: ` · ${item.chunkIndex + 1}구간` });
      if (item.inDialogue) {
        leftMeta.createSpan({ text: ' · 대화문' });
      }

      top.createSpan({
        text:
          item.status === 'accepted' ? '적용됨' : item.status === 'ignored' ? '무시됨' : '검토 필요',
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
          text: '수정 적용',
          cls: 'moonkata-btn moonkata-btn-primary',
        });
        acceptBtn.addEventListener('click', () => this.plugin.applySingleError(item));

        const ignoreBtn = leftBtns.createEl('button', {
          text: '무시',
          cls: 'moonkata-btn',
        });
        ignoreBtn.addEventListener('click', () => {
          item.status = 'ignored';
          this.plugin.refreshEditorUnderlines();
          this.render();
        });
      } else {
        leftBtns.createSpan({
          text: item.status === 'accepted' ? '노트에 반영됨' : '건너뜀',
          cls: 'moonkata-meta moonkata-status-label',
        });
      }

      const dictBtns = cardActions.createDiv('moonkata-card-btn-group');
      const fileDictBtn = dictBtns.createEl('button', {
        text: '파일 예외',
        cls: 'moonkata-btn',
      });
      fileDictBtn.title = '이 파일에서만 이 표현을 제외합니다';
      fileDictBtn.addEventListener('click', () =>
        void this.plugin.addFileDictionaryWord(item.filePath, item.original)
      );

      const globalDictBtn = dictBtns.createEl('button', {
        text: '전체 예외',
        cls: 'moonkata-btn',
      });
      globalDictBtn.title = '모든 파일에서 이 표현을 제외합니다';
      globalDictBtn.addEventListener('click', () => void this.plugin.addGlobalDictionaryWord(item.original));
    }

    // Restore scroll position so clicking 수정 적용 never jumps back to top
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
      text: `총 ${records.length}개 파일 중 ${doneFiles}개 완료 · 전체 오류 ${totalErrors}건 (미적용 ${totalPending}건)`,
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
          ? '검사 중...'
          : rec.status === 'pending'
            ? '대기 중'
            : rec.status === 'error'
              ? '오류'
              : pendingCount === 0
                ? '완료 (0건)'
                : `미적용 ${pendingCount}건`;

      top.createSpan({
        text: statusText,
        cls: pendingCount > 0 ? 'moonkata-type-spell' : 'moonkata-meta',
      });

      if (rec.status === 'done') {
        row.createDiv({
          text: `총 ${visible.length}건 · 맞춤법 ${spellCount} · 띄어쓰기 ${spaceCount}`,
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
      .setName('자동 분할 글자 수 단위')
      .setDesc('긴 노트를 몇 글자 단위로 나누어 순차 검사할지 설정합니다.')
      .addDropdown((dd) => {
        dd.addOption('650', '650자 (정밀)');
        dd.addOption('950', '950자 (권장)');
        dd.addOption('1400', '1,400자 (고속)');
        dd.setValue(String(this.plugin.settings.chunkMaxChars));
        dd.onChange(async (val) => {
          this.plugin.settings.chunkMaxChars = Number(val);
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('에디터 본문 인라인 물결 밑줄')
      .setDesc('옵시디언 편집기 본문 글자 아래에 맞춤법(빨강)·띄어쓰기(초록) 물결 밑줄을 표시합니다.')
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
      .setName('일괄 적용 전 자동 백업')
      .setDesc('모두 적용 또는 문장부호 통일 실행 직전에 원본 노트를 보관함 백업 폴더에 자동 저장합니다.')
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.autoBackupBeforeApplyAll);
        toggle.onChange(async (val) => {
          this.plugin.settings.autoBackupBeforeApplyAll = val;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('백업 저장 폴더 경로')
      .setDesc('원본 백업 파일이 저장될 보관함 내부 폴더 이름입니다.')
      .addText((text) => {
        text.setPlaceholder('글고침_백업');
        text.setValue(this.plugin.settings.backupFolder);
        text.onChange(async (val) => {
          this.plugin.settings.backupFolder = val.trim() || '글고침_백업';
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('대화문("...") 기본 제외')
      .setDesc('큰따옴표·작은따옴표 안의 대사는 교정 목록과 밑줄에서 제외합니다.')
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
      .setName('YAML frontmatter 건너뛰기')
      .setDesc('노트 맨 위의 --- 속성 영역을 맞춤법 검사 및 문장부호 통일에서 제외합니다.')
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.skipFrontmatter);
        toggle.onChange(async (val) => {
          this.plugin.settings.skipFrontmatter = val;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName('전체 공용 예외 사전')
      .setDesc('보관함 내 모든 노트에서 제외할 고유명사·작품 용어를 줄바꿈이나 쉼표로 구분해 입력하세요.')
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
          .setName('외부 맞춤법 검사기')
          .setDesc('맞춤법 검사를 실행하면 검사 대상 텍스트가 daum 맞춤법 검사기로 전송됩니다. 검사를 실행하지 않으면 전송하지 않습니다. 설정과 예외 사전은 보관함 안에 저장됩니다.');

        new Setting(containerEl)
          .setName('후원')
      .setDesc('이 플러그인이 유용했다면 buy me a coffee로 응원할 수 있습니다. (선택 사항)')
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

    this.addRibbonIcon('spell-check', '글고침: 현재 노트 맞춤법 자동 검사', () => {
      void this.runCheckOnActiveNote();
    });

    this.addCommand({
      id: 'check-current-note',
      name: '현재 노트 전체 맞춤법 자동 검사',
      callback: () => this.runCheckOnActiveNote(),
    });

    this.addCommand({
      id: 'check-current-folder',
      name: '현재 폴더 내 모든 화수 일괄 맞춤법 검사',
      callback: () => this.runCheckOnActiveFolder(),
    });

    this.addCommand({
      id: 'check-selection',
      name: '선택한 텍스트 맞춤법 검사',
      editorCallback: (editor, view) => this.runCheckOnSelection(editor, view as MarkdownView),
    });

    this.addCommand({
      id: 'unify-punctuation',
      name: '현재 노트 문장부호 일괄 통일',
      callback: () => this.unifyPunctuationInActiveNote(),
    });

    this.addCommand({
          id: 'open-speller-view',
          name: '글고침 교정 사이드바 열기',
          callback: () => this.activateView(),
        });

        this.addCommand({
          id: 'toggle-native-spellcheck',
          name: 'Obsidian 맞춤법 검사 켜기/끄기',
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
              .setTitle('글고침: 사이드바에서 보기')
              .setIcon('spell-check')
              .onClick(() => void this.showFileInSidebar(file));
          });
        } else if (file instanceof TFolder) {
          menu.addItem((item) => {
            item
              .setTitle('글고침: 폴더 전체 화수 맞춤법 검사')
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
              .setTitle(`글고침: 선택한 ${mdFiles.length}개 파일 일괄 검사`)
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
          new Notice('Obsidian 맞춤법 설정을 변경할 수 없습니다.');
          return false;
        }
      } catch {
        new Notice('Obsidian 맞춤법 설정을 변경하지 못했습니다.');
        return false;
      }

      await new Promise((resolve) => window.setTimeout(resolve, 100));
      const actual = this.getNativeSpellcheckEnabled();
      if (actual !== enabled) {
        new Notice(`Obsidian 맞춤법 설정을 변경하지 못했습니다. 현재: ${actual ? '켜짐' : '꺼짐'}`);
        return false;
      }

      this.refreshEditorUnderlines();
      this.refreshView();
      new Notice(`Obsidian 맞춤법 검사 ${enabled ? '켜짐' : '꺼짐'}`);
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
      new Notice('선택한 폴더에 검사할 마크다운(.md) 파일이 없습니다.');
      return;
    }

    await this.checkMultipleFiles(mdFiles);
  }

  async runCheckOnActiveFolder(): Promise<void> {
    const mdView = this.resolveTargetMarkdownView();
    if (!mdView || !mdView.file?.parent) {
      new Notice('열린 노트의 폴더를 찾을 수 없습니다.');
      return;
    }
    await this.checkFolderFiles(mdView.file.parent);
  }

  async checkMultipleFiles(files: TFile[]): Promise<void> {
    if (this.isChecking) {
      new Notice('이미 맞춤법 검사가 진행 중입니다.');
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
        this.progressLabel = `${i + 1}/${sortedFiles.length}화`;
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
              this.progressLabel = `${i + 1}/${sortedFiles.length}화 (${doneChunks}/${totalChunks}구간)`;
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
            record.errorMessage = err instanceof Error ? err.message : '검사 실패';
          }
        }
        this.refreshView();
      }

      if (!this.abortRequested) {
        new Notice(`폴더 일괄 검사 완료: ${sortedFiles.length}개 파일`);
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
      new Notice('검사할 마크다운 노트를 먼저 열어 주세요.');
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
      new Notice('대상 노트를 찾을 수 없습니다.');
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
      new Notice('대상 노트의 폴더를 찾을 수 없습니다.');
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
      new Notice('이미 맞춤법 검사가 진행 중입니다.');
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
          this.progressLabel = `${done}/${total}구간`;
          this.progressPercent = total > 0 ? Math.round((done / total) * 100) : 0;
          this.errorsByFile.set(file.path, [...partialErrors]);
          this.refreshEditorUnderlines();
          this.refreshView();
        }
      );

      this.errorsByFile.set(file.path, found);
      if (!this.abortRequested) {
        new Notice(`맞춤법 검사 완료: ${this.getVisibleErrorsForFile(file.path).length}건 발견`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '알 수 없는 오류';
      new Notice(`맞춤법 검사 중 오류가 발생했습니다: ${msg}`);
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

  focusErrorInEditor(item: SpellErrorItem): void {
    const mdView = this.resolveTargetMarkdownView();
    if (!mdView) return;
    const editor = mdView.editor;
    const fromPos = editor.offsetToPos(item.globalStart);
    const toPos = editor.offsetToPos(item.globalEnd);
    editor.setSelection(fromPos, toPos);
    editor.scrollIntoView({ from: fromPos, to: toPos }, true);
  }

  applySingleError(item: SpellErrorItem): void {
    const mdView = this.resolveTargetMarkdownView();
    if (!mdView || mdView.file?.path !== item.filePath) {
      new Notice('대상 노트가 열려 있지 않습니다.');
      return;
    }

    const editor = mdView.editor;
    const fromPos = editor.offsetToPos(item.globalStart);
    const toPos = editor.offsetToPos(item.globalEnd);
    const currentSlice = editor.getRange(fromPos, toPos);

    if (currentSlice !== item.original) {
      new Notice('해당 문장이 이미 수정되었거나 위치가 변경되어 다시 검사해 주세요.');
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
  }

  async applyAllVisible(): Promise<void> {
    const mdView = this.resolveTargetMarkdownView();
    if (!mdView || !mdView.file) {
      new Notice('대상 노트를 찾을 수 없습니다.');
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
      new Notice('원고 내용이 변경되어 일괄 적용할 항목이 없습니다. 다시 검사해 주세요.');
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
        ? `백업 저장(${backupPath}) 후 ${appliedItems.length}건의 교정을 한 번에 적용했습니다.`
        : `${appliedItems.length}건의 교정을 노트에 한 번에 적용했습니다.`
    );
    this.refreshEditorUnderlines();
    this.refreshView();
  }

  async unifyPunctuationInActiveNote(): Promise<void> {
    const mdView = this.resolveTargetMarkdownView();
    if (!mdView || !mdView.file) {
      new Notice('문장부호를 통일할 노트를 먼저 열어 주세요.');
      return;
    }

    const { quoteTargetStyle, thoughtQuoteTargetStyle, ellipsisTargetStyle, skipFrontmatter } = this.settings;
    if (quoteTargetStyle === 'keep' && thoughtQuoteTargetStyle === 'keep' && ellipsisTargetStyle === 'keep') {
      new Notice('따옴표 또는 말줄임표 통일 옵션을 하나 이상 선택해 주세요.');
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
      new Notice('통일이 필요한 따옴표나 말줄임표가 없습니다.');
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
        ? `백업 저장 후 문장부호 ${unified.changes}곳을 일괄 통일했습니다.`
        : `문장부호 ${unified.changes}곳을 일괄 통일했습니다.`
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
        console.error('MoonKata 예외 사전 파일을 읽지 못했습니다:', path, error);
      }
    }
  }

  async addExceptionDictionaryFile(notePath: string | null, dictionaryPath: string): Promise<void> {
    if (!notePath) {
      new Notice('예외 사전을 연결할 노트를 먼저 열어 주세요.');
      return;
    }
    const file = this.app.vault.getAbstractFileByPath(dictionaryPath);
    if (!(file instanceof TFile)) {
      new Notice('예외 사전 파일을 찾을 수 없습니다.');
      return;
    }
    const list = this.settings.perFileDictionaryFiles[notePath] ?? [];
    if (list.includes(dictionaryPath)) {
      new Notice('이미 이 노트에 연결된 예외 사전입니다.');
      return;
    }
    this.settings.perFileDictionaryFiles[notePath] = [...list, dictionaryPath];
    await this.saveSettings();
    await this.refreshDictionaryFiles();
    this.refreshEditorUnderlines();
    this.refreshView();
    new Notice(`'${file.name}'을(를) 이 노트의 예외 사전으로 연결했습니다.`);
  }

  async addGlobalDictionaryWord(word: string): Promise<void> {
      const cleaned = cleanDictionaryWord(word) || word.trim();
    if (!cleaned) return;
    if (!this.settings.customDictionary.includes(cleaned)) {
      this.settings.customDictionary.push(cleaned);
      await this.saveSettings();
      new Notice(`'${cleaned}'을(를) 전체 예외 사전에 등록했습니다.`);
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
      new Notice(`'${cleaned}'을(를) 현재 파일 예외 사전에 등록했습니다.`);
    }
    this.refreshEditorUnderlines();
    this.refreshView();
  }
}
