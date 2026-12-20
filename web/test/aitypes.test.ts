import { describe, expect, it } from 'vitest';
import { AI_PROVIDERS, CACHE_WRITE_FALLBACK, CACHE_WRITE_LABEL, PROVIDER_LABEL, PROVIDER_VENDOR, providerOfModel } from '../src/aitypes';

// El proveedor de un modelo se decide por su nombre con la misma regla que el
// servidor (`server/src/aiproviders.ts`): si cambia allí, cambia aquí.
describe('proveedor de un modelo por su nombre', () => {
  it('reconoce los de Anthropic y los de OpenAI; el resto es de Gemini', () => {
    expect(providerOfModel('claude-sonnet-5-5')).toBe('anthropic');
    for (const m of ['gpt-6.2-sol', 'gpt-4o-mini', 'chatgpt-4o-latest', 'codex-mini-latest', 'o3', 'o4-mini', 'chat-latest']) expect(providerOfModel(m), m).toBe('openai');
    for (const m of ['gemini-4-carbon', 'gemini-2.5-flash', 'omni-moderation-latest', 'otro-modelo']) expect(providerOfModel(m), m).toBe('gemini');
  });

  it('cada proveedor tiene su nombre, quien publica su tarifa y sus dos escrituras de caché', () => {
    expect(AI_PROVIDERS).toEqual(['gemini', 'anthropic', 'openai']);
    for (const p of AI_PROVIDERS) {
      expect(PROVIDER_LABEL[p]).toBeTruthy();
      expect(PROVIDER_VENDOR[p]).toBeTruthy();
      expect(CACHE_WRITE_LABEL[p].corta).not.toBe(CACHE_WRITE_LABEL[p].larga);
    }
    expect(CACHE_WRITE_LABEL.openai).toEqual({ corta: '30 min', larga: '12 h' });
    // Los mismos recargos que cobra el servidor cuando la casilla queda vacía.
    expect(CACHE_WRITE_FALLBACK.anthropic).toEqual({ corta: '1,25', larga: '2' });
    expect(CACHE_WRITE_FALLBACK.openai).toEqual({ corta: '1,25', larga: '2,5' });
  });
});
