// `provider: none`: the step generates nothing. Every call returns NoGenerationConfigured, so the
// caller falls back to the media library and the server-side templates. No reservation, no cost.

import type {
  ImageModel,
  ModelStep,
  NoGenerationConfigured,
  Provider,
  SpeechModel,
  VideoModel,
} from '../types.js';

/**
 * Whether a media step's model can make anything: false for no model and for `provider: none`.
 * What the drafter is told before it plans a `generate` slot.
 */
export const generatesMedia = (model: { readonly provider: Provider } | null | undefined) =>
  model != null && model.provider !== 'none';

const DEFAULT_REASON = 'generation is turned off for this step (provider: none)';

export function noGeneration(step: ModelStep, reason = DEFAULT_REASON): NoGenerationConfigured {
  return { kind: 'no-generation', step, reason };
}

export function createNoImageModel(reason?: string): ImageModel {
  return {
    provider: 'none',
    model: 'none',
    generate: async () => noGeneration('image', reason),
  };
}

export function createNoSpeechModel(reason?: string): SpeechModel {
  return {
    provider: 'none',
    model: 'none',
    generate: async () => noGeneration('voice', reason),
  };
}

export function createNoVideoModel(reason?: string): VideoModel {
  const noJobs = () =>
    Promise.reject(new Error('provider none: there are no video jobs to poll or release'));
  return {
    provider: 'none',
    model: 'none',
    submit: async () => noGeneration('video', reason),
    generate: async () => noGeneration('video', reason),
    poll: noJobs,
    release: noJobs,
  };
}
