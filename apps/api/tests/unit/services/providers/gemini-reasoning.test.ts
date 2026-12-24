import { describe, expect, it } from 'bun:test';

import {
  buildInteractionsThinkingConfig,
  buildTextThinkingConfig,
} from '../../../../src/services/providers/gemini/reasoning-config';

describe('buildTextThinkingConfig', () => {
  describe('Gemini 3 models', () => {
    it('maps high effort to thinkingLevel HIGH', () => {
      const config = buildTextThinkingConfig('gemini-3-pro-preview', true, 'high');
      expect(config).toEqual({ includeThoughts: true, thinkingLevel: 'HIGH' });
    });

    it('maps medium effort to thinkingLevel MEDIUM', () => {
      const config = buildTextThinkingConfig('gemini-3-flash-preview', true, 'medium');
      expect(config).toEqual({ includeThoughts: true, thinkingLevel: 'MEDIUM' });
    });

    it('maps low effort to thinkingLevel LOW', () => {
      const config = buildTextThinkingConfig('gemini-3.1-pro', true, 'low');
      expect(config).toEqual({ includeThoughts: true, thinkingLevel: 'LOW' });
    });

    it('uses LOW when thinking disabled on Pro (cannot fully disable)', () => {
      const config = buildTextThinkingConfig('gemini-3-pro-preview', false, 'high');
      expect(config).toEqual({ includeThoughts: false, thinkingLevel: 'LOW' });
    });

    it('uses MINIMAL when thinking disabled on Flash', () => {
      const config = buildTextThinkingConfig('gemini-3-flash-preview', false, 'high');
      expect(config).toEqual({ includeThoughts: false, thinkingLevel: 'MINIMAL' });
    });

    it('uses MINIMAL when thinking disabled on Flash-Lite', () => {
      const config = buildTextThinkingConfig('gemini-3.1-flash-lite', false, 'medium');
      expect(config).toEqual({ includeThoughts: false, thinkingLevel: 'MINIMAL' });
    });
  });

  describe('Gemini 2.5 models', () => {
    it('maps medium effort to thinkingBudget 8192', () => {
      const config = buildTextThinkingConfig('gemini-2.5-pro-preview', true, 'medium');
      expect(config).toEqual({ includeThoughts: true, thinkingBudget: 8192 });
    });

    it('maps low effort to thinkingBudget 1024', () => {
      const config = buildTextThinkingConfig('gemini-2.5-flash', true, 'low');
      expect(config).toEqual({ includeThoughts: true, thinkingBudget: 1024 });
    });

    it('maps high effort to 32768 for Pro', () => {
      const config = buildTextThinkingConfig('gemini-2.5-pro-preview', true, 'high');
      expect(config).toEqual({ includeThoughts: true, thinkingBudget: 32768 });
    });

    it('maps high effort to 24576 for Flash', () => {
      const config = buildTextThinkingConfig('gemini-2.5-flash', true, 'high');
      expect(config).toEqual({ includeThoughts: true, thinkingBudget: 24576 });
    });

    it('uses budget 0 when thinking disabled on Flash (can disable)', () => {
      const config = buildTextThinkingConfig('gemini-2.5-flash', false, 'high');
      expect(config).toEqual({ includeThoughts: false, thinkingBudget: 0 });
    });

    it('uses budget 128 when thinking disabled on Pro (minimum)', () => {
      const config = buildTextThinkingConfig('gemini-2.5-pro-preview', false, 'high');
      expect(config).toEqual({ includeThoughts: false, thinkingBudget: 128 });
    });
  });

  describe('Legacy models (Gemini 2.0 and older)', () => {
    it('returns undefined for gemini-2.0-flash', () => {
      expect(buildTextThinkingConfig('gemini-2.0-flash', true, 'high')).toBeUndefined();
    });

    it('returns undefined for gemini-1.5-pro', () => {
      expect(buildTextThinkingConfig('gemini-1.5-pro', false, 'medium')).toBeUndefined();
    });
  });
});

describe('the lowest level when thinking is off', () => {
  // https://ai.google.dev/gemini-api/docs/thinking#thinking-levels
  it.each([
    ['gemini-4-carbon', 'low'],
    ['gemini-4-neon', 'low'],
    ['gemini-4-hydrogen', 'low'],
    ['gemini-3.8-flash', 'low'],
    ['gemini-3.7-flash', 'low'],
    ['gemini-flash-latest', 'low'],
    ['gemini-3.1-pro-preview', 'low'],
    ['gemini-helium', 'minimal'],
    ['gemini-3.6-flash', 'minimal'],
    ['gemini-3.5-flash', 'minimal'],
    ['gemini-3.5-flash-lite', 'minimal'],
    ['gemini-3.1-flash-lite', 'minimal'],
    ['gemini-3-flash-preview', 'minimal'],
    ['gemini-robotics-er-2-preview', 'minimal'],
  ])('sends %s the level %s', (modelName, level) => {
    expect(buildTextThinkingConfig(modelName, false, 'high')).toEqual({
      includeThoughts: false,
      thinkingLevel: level.toUpperCase(),
    });
    expect(buildInteractionsThinkingConfig(modelName, false, 'high')).toEqual({
      thinking_level: level,
      thinking_summaries: 'auto',
    });
  });

  it('sends no thinking config to a speech model, which does not accept one', () => {
    expect(buildTextThinkingConfig('gemini-3.8-flash-tts', false, 'high')).toBeUndefined();
  });
});

describe('buildInteractionsThinkingConfig', () => {
  describe('Gemini 3 models', () => {
    it('maps low effort to thinking_level low', () => {
      const config = buildInteractionsThinkingConfig('gemini-3-pro-preview', true, 'low');
      expect(config).toEqual({ thinking_level: 'low', thinking_summaries: 'auto' });
    });

    it('maps high effort to thinking_level high', () => {
      const config = buildInteractionsThinkingConfig('gemini-3-flash-preview', true, 'high');
      expect(config).toEqual({ thinking_level: 'high', thinking_summaries: 'auto' });
    });

    it('uses low when thinking disabled on Pro', () => {
      const config = buildInteractionsThinkingConfig('gemini-3-pro-preview', false, 'high');
      expect(config).toEqual({ thinking_level: 'low', thinking_summaries: 'auto' });
    });

    it('uses minimal when thinking disabled on Flash', () => {
      const config = buildInteractionsThinkingConfig('gemini-3.1-flash-preview', false, 'high');
      expect(config).toEqual({ thinking_level: 'minimal', thinking_summaries: 'auto' });
    });
  });

  describe('Gemini 2.5 models (thinking_summaries only, no thinking_level)', () => {
    it('returns thinking_summaries auto for 2.5 Pro with thinking enabled', () => {
      expect(buildInteractionsThinkingConfig('gemini-2.5-pro-preview', true, 'high')).toEqual({
        thinking_summaries: 'auto',
      });
    });

    it('returns thinking_summaries auto for 2.5 Flash with thinking enabled', () => {
      expect(buildInteractionsThinkingConfig('gemini-2.5-flash', true, 'medium')).toEqual({
        thinking_summaries: 'auto',
      });
    });

    it('returns undefined for 2.5 Flash with thinking disabled', () => {
      expect(buildInteractionsThinkingConfig('gemini-2.5-flash', false, 'medium')).toBeUndefined();
    });

    it('returns undefined for 2.5 Pro with thinking disabled', () => {
      expect(
        buildInteractionsThinkingConfig('gemini-2.5-pro-preview', false, 'low')
      ).toBeUndefined();
    });
  });

  describe('Legacy models (Gemini 2.0 and older)', () => {
    it('returns undefined for gemini-2.0-flash', () => {
      expect(buildInteractionsThinkingConfig('gemini-2.0-flash', true, 'high')).toBeUndefined();
    });

    it('returns undefined for gemini-1.5-pro', () => {
      expect(buildInteractionsThinkingConfig('gemini-1.5-pro', false, 'medium')).toBeUndefined();
    });
  });
});
