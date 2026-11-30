import type { Editor, JSONContent } from '@tiptap/core';
import { workbenchTaskReferenceFromHref } from '../../shared/buildrWorkbenchReference';
import { flushDraft, getDraft, saveDraft } from '@/lib/composerDraftStore';
import { assertPluginUiDraftWritable, dispatchComposerEdit, editPluginUiDraft } from './pluginUiContext';

type WorkbenchLink = { reference: string; href: string; title: string };

function workbenchMark(node: JSONContent) {
  return node.type === 'text' ? node.marks?.find(mark => mark.type === 'workbenchTaskLink') : undefined;
}

// Return the original document for a current link and undefined when it needs appending.
// Adjacent marked text can be split by the user's inline formatting.
function refreshLink(node: JSONContent, link: WorkbenchLink): JSONContent | undefined {
  const children = node.content ?? [];
  for (const [index, child] of children.entries()) {
    if (workbenchTaskReferenceFromHref(workbenchMark(child)?.attrs?.href) === link.reference) {
      let end = index + 1;
      while (end < children.length && workbenchTaskReferenceFromHref(workbenchMark(children[end])?.attrs?.href) === link.reference) end++;
      const run = children.slice(index, end);
      const titleCurrent = run.map(text => text.text).join('') === link.title;
      if (titleCurrent && run.every(text => workbenchMark(text)?.attrs?.href === link.href)) return node;
      const updated = (titleCurrent ? run : [{ ...child, text: link.title }]).map(text => ({
        ...text,
        marks: text.marks?.map(mark => mark.type === 'workbenchTaskLink'
          ? { ...mark, attrs: { ...mark.attrs, href: link.href } } : mark),
      }));
      return { ...node, content: [...children.slice(0, index), ...updated, ...children.slice(end)] };
    }
    if (child.content) {
      const updated = refreshLink(child, link);
      if (updated) return updated === child ? node : {
        ...node, content: [...children.slice(0, index), updated, ...children.slice(index + 1)],
      };
    }
  }
}

// Apply just the changed range. The editor maps its live selection and undo history
// through the transaction, even when the workbench has temporarily taken focus.
function refreshEditorLink(editor: Editor, updated: JSONContent) {
  const { doc, tr } = editor.state;
  const next = editor.schema.nodeFromJSON(updated);
  const start = doc.content.findDiffStart(next.content);
  const end = doc.content.findDiffEnd(next.content);
  if (start === null || !end) return;
  // Repeated text can leave the unchanged prefix and suffix overlapping.
  const overlap = Math.max(0, start - Math.min(end.a, end.b));
  dispatchComposerEdit(editor, tr.replace(start, end.a + overlap, next.slice(start, end.b + overlap)), true);
}

export function writeWorkbenchTaskDraft(sessionId: string, link: WorkbenchLink) {
  const editor = assertPluginUiDraftWritable(sessionId);
  if (editor?.view.composing) throw new Error('MCP_APP_DRAFT_UNAVAILABLE');
  flushDraft(sessionId);
  const draft = getDraft(sessionId);
  const current = editor?.getJSON() ?? draft?.text ?? { type: 'doc', content: [] };
  const updated = refreshLink(current, link);
  if (updated === current) return;
  const paragraph: JSONContent = { type: 'paragraph', content: [{ type: 'text', text: link.title,
    marks: [{ type: 'workbenchTaskLink', attrs: { href: link.href } }] }] };
  if (editor) {
    if (updated) refreshEditorLink(editor, updated);
    else editPluginUiDraft(editor, { type: 'doc', content: [paragraph] }, 'append');
  } else {
    saveDraft(sessionId, { ...draft, attachments: draft?.attachments ?? [],
      text: updated ?? { ...current, content: [...(current.content ?? []), paragraph] } });
  }
  flushDraft(sessionId);
  const actual = editor?.getJSON() ?? getDraft(sessionId)?.text;
  if (!actual || refreshLink(actual, link) !== actual) throw new Error('MCP_APP_DRAFT_UNAVAILABLE');
}
