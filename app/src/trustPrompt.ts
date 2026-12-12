// Asks the user to trust settings that came with a repository (`.shellharbor/project.json`):
// the automation recipe or a saved command, shown in full. The trust itself is kept and enforced
// by the backend (`src-tauri/src/trust.rs`); this only shows the question (`TrustDialog.tsx`).

import { create } from "zustand";

export interface TrustQuestion {
  title: string;
  intro: string;
  /** Label and full value; values are shown with their line breaks. */
  rows: [string, string][];
}

interface TrustPromptState {
  question: (TrustQuestion & { answer: (ok: boolean) => void }) | null;
}

export const useTrustPrompt = create<TrustPromptState>(() => ({ question: null }));

/** Shows the question; resolves `true` for "Trust", `false` for "Cancel". */
export function askTrust(q: TrustQuestion): Promise<boolean> {
  useTrustPrompt.getState().question?.answer(false);
  return new Promise((resolve) => {
    useTrustPrompt.setState({
      question: {
        ...q,
        answer: (ok) => {
          useTrustPrompt.setState({ question: null });
          resolve(ok);
        },
      },
    });
  });
}
