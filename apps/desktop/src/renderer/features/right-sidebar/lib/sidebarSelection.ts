import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';

let selection = 0;

export function captureSidebarSelection() {
  const at = selection;
  const owner = getDataOwnerGeneration();
  return () => at === selection && isDataOwnerGenerationCurrent(owner);
}

export function beginSidebarSelection() {
  selection += 1;
  return captureSidebarSelection();
}
