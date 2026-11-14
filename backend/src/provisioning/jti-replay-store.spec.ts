import { JtiReplayStore } from './jti-replay-store';

describe('JtiReplayStore', () => {
  it('accepts a jti once and reports the replay', () => {
    const store = new JtiReplayStore(10);
    expect(store.claim('a', 160, 100)).toBe('accepted');
    expect(store.claim('a', 160, 101)).toBe('replayed');
  });

  it('forgets a jti once its token has expired', () => {
    const store = new JtiReplayStore(10);
    store.claim('a', 160, 100);
    expect(store.claim('b', 230, 170)).toBe('accepted');
    expect(store.size).toBe(1);
  });

  it('fails closed when full of unexpired jti values, and recovers as they expire', () => {
    const store = new JtiReplayStore(2);
    expect(store.claim('a', 160, 100)).toBe('accepted');
    expect(store.claim('b', 170, 100)).toBe('accepted');
    expect(store.claim('c', 170, 100)).toBe('full');
    // A full store still recognises a replay rather than forgetting it.
    expect(store.claim('a', 160, 100)).toBe('replayed');
    expect(store.claim('c', 230, 165)).toBe('accepted');
  });
});
