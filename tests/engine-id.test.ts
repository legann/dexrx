import { ReactiveGraphEngine } from '../lib/dexrx/src/engine/engine';
import { NodeRegistry } from '../lib/dexrx/src/engine/registry';

type CryptoWithOptionalRandomUUID = {
  randomUUID?: () => string;
};

const originalCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

function setGlobalCrypto(value: CryptoWithOptionalRandomUUID | undefined): void {
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    writable: true,
    value,
  });
}

function restoreGlobalCrypto(): void {
  if (originalCryptoDescriptor) {
    Object.defineProperty(globalThis, 'crypto', originalCryptoDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, 'crypto');
  }
}

function readGeneratedEngineId(options: { engineId?: string } = {}): string {
  const engine = new ReactiveGraphEngine(new NodeRegistry(), {
    autoStart: false,
    ...options,
  });

  try {
    return engine.exportState().engineId;
  } finally {
    engine.destroy();
  }
}

describe('engine ID generation', () => {
  afterEach(() => {
    restoreGlobalCrypto();
    jest.restoreAllMocks();
  });

  it('uses globalThis.crypto.randomUUID when available', () => {
    const randomUUID = jest.fn(() => 'secure-engine-id');
    setGlobalCrypto({ randomUUID });

    expect(readGeneratedEngineId()).toBe('secure-engine-id');
    expect(randomUUID).toHaveBeenCalledTimes(1);
  });

  it('falls back without throwing when globalThis.crypto is unavailable', () => {
    setGlobalCrypto(undefined);

    expect(() => readGeneratedEngineId()).not.toThrow();
    expect(readGeneratedEngineId()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
  });

  it('falls back without throwing when crypto.randomUUID is unavailable', () => {
    setGlobalCrypto({});

    expect(() => readGeneratedEngineId()).not.toThrow();
    expect(readGeneratedEngineId()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
  });

  it('preserves an explicitly supplied engineId without generating another ID', () => {
    const randomUUID = jest.fn(() => 'generated-engine-id');
    setGlobalCrypto({ randomUUID });

    expect(readGeneratedEngineId({ engineId: 'explicit-engine-id' })).toBe('explicit-engine-id');
    expect(randomUUID).not.toHaveBeenCalled();
  });
});
