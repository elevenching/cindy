import {
  CalendarDays,
  createLucideIcon,
  ChartColumn,
  Code,
  ContactRound,
  Globe,
  MessageCircle,
  Podcast,
  Puzzle,
  TabletSmartphone,
  Workflow,
  type LucideIcon,
} from 'lucide-react';

import { DatabaseStackIcon } from '@/components/sidebar/DatabaseStackIcon';
import { FolderOpenMotionIcon } from '@/components/sidebar/FolderOpenMotionIcon';
import { ImageSunriseIcon } from '@/components/sidebar/ImageSunriseIcon';
import type { GhostMainViewDecl, GhostMainViewIcon } from '../../shared/ghost';

export const BuildrNavigationIcon = createLucideIcon('BuildrNavigation', [
  ['path', { d: 'm5 9 7-5 7 4v4l-3 2-4-2 7 4v3l-7 3-7-4v-6', key: 'outline' }],
  ['path', { d: 'm5 9 3 2m0-3 7-4m-3 14 4-2', key: 'folds' }],
]);

export const MAIN_VIEW_ICONS = {
  puzzle: Puzzle,
  globe: Globe,
  code: Code,
  folder: FolderOpenMotionIcon,
  database: DatabaseStackIcon,
  'chart-column': ChartColumn,
  image: ImageSunriseIcon,
  'message-circle': MessageCircle,
  'calendar-days': CalendarDays,
  'tablet-smartphone': TabletSmartphone,
  'contact-round': ContactRound,
  podcast: Podcast,
  workflow: Workflow,
} satisfies Record<GhostMainViewIcon, LucideIcon> & Record<string, LucideIcon>;

export type MainViewIconName = keyof typeof MAIN_VIEW_ICONS;

function isMainViewIconName(name: unknown): name is MainViewIconName {
  return typeof name === 'string' && Object.hasOwn(MAIN_VIEW_ICONS, name);
}

export function mainViewIconName(view?: GhostMainViewDecl): MainViewIconName {
  if (isMainViewIconName(view?.preferredIcon)) return view.preferredIcon;
  return isMainViewIconName(view?.icon) ? view.icon : 'puzzle';
}
