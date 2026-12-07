export interface StartupWorkCandidate {
  id: string;
  title: string;
  project: string | null;
  progress: string | null;
  interruptedAt: number;
  group: { id: string; title: string } | null;
}

export interface StartupWorkBatch {
  id: string;
  candidates: StartupWorkCandidate[];
}
