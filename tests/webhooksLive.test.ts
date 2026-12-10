import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectWebhooksLive } from '../scripts/webhook-ui/webhooks-live.js';

describe('webhook UI push channel', () => {
  afterEach(() => { vi.useRealTimers(); });
  function setup() {
    const sources: FakeSource[] = [];
    class FakeSource {
      listeners = new Map<string, Function>();
      closed = false;
      onerror?: () => void;
      constructor(public url: string) { sources.push(this); }
      addEventListener(name: string, handler: Function) { this.listeners.set(name, handler); }
      close() { this.closed = true; }
      emit(name: string, data: unknown = {}) { this.listeners.get(name)?.({ data: JSON.stringify(data) }); }
    }
    const app = { callServerTool: vi.fn(async () => ({ _meta: { navigationStream: { url: 'https://example.test/agentbase/navigation/stream?ticket=' + Math.random() } } })) };
    const onChange = vi.fn(), onState = vi.fn();
    const stop = connectWebhooksLive(app, { origin: 'https://example.test', onChange, onState, EventSourceImpl: FakeSource });
    return { sources, app, onChange, onState, stop };
  }
  it('stays idle without reads or connection requests until the server pushes a change', async () => {
    vi.useFakeTimers(); const f = setup(); await vi.advanceTimersByTimeAsync(0);
    f.sources[0].emit('data_ready');
    expect(f.onChange).toHaveBeenCalledWith({ connected: true }); f.onChange.mockClear();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(f.app.callServerTool).toHaveBeenCalledTimes(1);
    expect(f.app.callServerTool).toHaveBeenCalledWith({ name: 'agentbase_navigation_connect', arguments: {} });
    expect(f.onChange).not.toHaveBeenCalled();
    f.sources[0].emit('data_changed', { table: 'integrations__dummy' });
    expect(f.onChange).toHaveBeenCalledExactlyOnceWith({ table: 'integrations__dummy' });
    f.stop(); expect(f.sources[0].closed).toBe(true); expect(vi.getTimerCount()).toBe(0);
  });
  it('reconnects with a fresh single-use ticket and ignores callbacks from the closed stream', async () => {
    vi.useFakeTimers(); const f = setup(); await vi.advanceTimersByTimeAsync(0);
    f.sources[0].onerror!(); expect(f.sources[0].closed).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.app.callServerTool).toHaveBeenCalledTimes(2); expect(f.sources[1].url).not.toBe(f.sources[0].url);
    f.sources[0].emit('data_changed', { table: 'stale' }); expect(f.onChange).not.toHaveBeenCalled();
    f.sources[1].emit('data_ready'); expect(f.onState).toHaveBeenLastCalledWith('live');
    f.sources[1].emit('revoked'); expect(f.onState).toHaveBeenLastCalledWith('revoked');
    await vi.advanceTimersByTimeAsync(60_000); expect(f.app.callServerTool).toHaveBeenCalledTimes(2);
    expect(f.sources[1].closed).toBe(true); f.stop();
  });
});
