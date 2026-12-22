import type { JSONContent } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';

const ATOM_CHIP_TYPES = new Set(['mentionChip', 'pastedTextChip', 'composerQuote']);

export function docContainsAtomChip(doc: ProseMirrorNode): boolean {
  let found = false;
  doc.descendants((node) => {
    if (found) return false;
    if (ATOM_CHIP_TYPES.has(node.type.name)) found = true;
    return !found;
  });
  return found;
}

export function docContainsStructuredList(doc: ProseMirrorNode): boolean {
  let found = false;
  doc.descendants((node) => {
    if (node.type.name === 'bulletList' || node.type.name === 'orderedList') {
      found = true;
      return false;
    }
    return !found;
  });
  return found;
}

export function composerDocIsEmpty(doc: ProseMirrorNode): boolean {
  const name = doc.type.name;
  if (ATOM_CHIP_TYPES.has(name) || name === 'bulletList' || name === 'orderedList') return false;
  if (doc.isLeaf) return doc.textContent.trim().length === 0;
  for (let i = 0; i < doc.childCount; i += 1) {
    if (!composerDocIsEmpty(doc.child(i))) return false;
  }
  return true;
}

function startsUnclosedCodeFence(text: string): boolean {
  const match = text.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  return Boolean(match && !(match[1][0] === '`' && match[2].includes('`')));
}

export function isMultilineComposerText(text: string): boolean {
  return text.includes('\n') || startsUnclosedCodeFence(text);
}

export function composerDocIsMultiline(doc: ProseMirrorNode): boolean {
  if (doc.childCount > 1) return true;
  let multiline = false;
  doc.descendants((node) => {
    if (multiline) return false;
    const name = node.type.name;
    if (
      name === 'hardBreak' ||
      name === 'codeBlock' ||
      name === 'bulletList' ||
      name === 'orderedList'
    ) {
      multiline = true;
      return false;
    }
    if (node.isText && node.text?.includes('\n')) {
      multiline = true;
      return false;
    }
    return true;
  });
  if (multiline) return true;
  const firstChild = doc.firstChild;
  if (firstChild && firstChild.type.name === 'paragraph') {
    const text = firstChild.textBetween(0, firstChild.content.size, '\n', '\uFFFC');
    if (isMultilineComposerText(text)) return true;
  }
  return false;
}

export function isSmartComposerDraftMultiline(input: {
  doc?: ProseMirrorNode | null;
  voiceBusyOnCurrentComposer: boolean;
  voiceDraftText: string;
}): boolean {
  if (input.doc && composerDocIsMultiline(input.doc)) return true;
  return input.voiceBusyOnCurrentComposer && isMultilineComposerText(input.voiceDraftText);
}

export function compactRestoredComposerParagraphs(doc: JSONContent): JSONContent {
  if (doc.type !== 'doc' || !doc.content) return doc;
  const vacantInline = (node: JSONContent) =>
    node.type === 'hardBreak' || (node.type === 'text' && !node.text?.trim());
  const vacantParagraph = (node: JSONContent) =>
    node.type === 'paragraph' && (node.content ?? []).every(vacantInline);
  const start = doc.content.findIndex(node => !vacantParagraph(node));
  if (start === -1) return { ...doc, content: [{ type: 'paragraph' }] };
  const end = doc.content.findLastIndex(node => !vacantParagraph(node));
  const content = doc.content.slice(start, end + 1);
  const first = content[0]!;
  if (first.type === 'paragraph' && first.content?.some(node => !vacantInline(node))) {
    const leading = first.content.slice(0, first.content.findIndex(node => !vacantInline(node)));
    const lastBreak = leading.findLastIndex(node => node.type === 'hardBreak');
    if (lastBreak !== -1) content[0] = { ...first, content: first.content.slice(lastBreak + 1) };
  }
  const last = content.at(-1)!;
  if (last.type === 'paragraph' && last.content?.some(node => !vacantInline(node))) {
    const lastVisible = last.content.findLastIndex(node => !vacantInline(node));
    const firstBreak = last.content.findIndex((node, index) => index > lastVisible && node.type === 'hardBreak');
    if (firstBreak !== -1) content[content.length - 1] = { ...last, content: last.content.slice(0, firstBreak) };
  }
  return { ...doc, content };
}
