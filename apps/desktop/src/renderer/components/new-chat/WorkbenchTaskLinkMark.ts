import { isSeparateLinkActivation } from '../chat/linkInteraction';
import { Mark } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { workbenchTaskReferenceFromHref } from '../../../shared/buildrWorkbenchReference';

export const WorkbenchTaskLinkMark = Mark.create<{ open(href: string, separate?: boolean): void }>({
  name: 'workbenchTaskLink',
  inclusive: false,
  addOptions() {
    return { open: () => {} };
  },
  addAttributes() {
    return { href: { default: null } };
  },
  parseHTML() {
    return [{
      tag: 'a[href]',
      getAttrs: element => {
        const href = element.getAttribute('href');
        return workbenchTaskReferenceFromHref(href) ? { href } : false;
      },
    }];
  },
  renderHTML({ mark }) {
    const href = mark.attrs.href;
    if (!workbenchTaskReferenceFromHref(href)) return ['span', 0];
    return ['a', { href, 'data-buildr-workbench-task': '', class: 'cursor-pointer underline underline-offset-2' }, 0];
  },
  addProseMirrorPlugins() {
    const open = this.options.open;
    const activate = (event: MouseEvent | KeyboardEvent) => {
      const link = event.target instanceof Element
        ? event.target.closest<HTMLAnchorElement>('a[data-buildr-workbench-task]')
        : null;
      const href = link?.getAttribute('href');
      if (!href || !workbenchTaskReferenceFromHref(href)) return false;
      event.preventDefault();
      event.stopPropagation();
      if (isSeparateLinkActivation(event)) open(href, true);
      else open(href);
      return true;
    };
    return [new Plugin({
      props: {
        handleDOMEvents: {
          click: (_view, event) => activate(event),
          auxclick: (_view, event) => event.button === 1 && activate(event),
          keydown: (_view, event) => event.key === 'Enter' && activate(event),
        },
      },
    })];
  },
});
