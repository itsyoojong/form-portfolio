/** Versioned display policy. Scores encode directions, not measured resonance magnitudes. */
export type FeedbackPolicy = {
  version: string;
  direction: { matched: number; opposite: number; unavailable: number };
  target: {
    entryBMax: number;
    entryScoreMin: number;
    sustainBMax: number;
    sustainScoreMin: number;
    entryMs: number;
    releaseMs: number;
    stableGlowMs: number;
  };
  visual: { dotHeight: number; barExtension: number };
};

export const FEEDBACK_POLICY: Readonly<FeedbackPolicy> = Object.freeze({
  version: 'form-feedback-policy-v1',
  direction: Object.freeze({ matched: 1, opposite: 0.25, unavailable: 0 }),
  target: Object.freeze({
    entryBMax: 0.16,
    entryScoreMin: 0.86,
    sustainBMax: 0.25,
    sustainScoreMin: 0.77,
    entryMs: 400,
    releaseMs: 320,
    stableGlowMs: 2600,
  }),
  visual: Object.freeze({ dotHeight: 58, barExtension: 190 }),
});
