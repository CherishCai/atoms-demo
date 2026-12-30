import { vi } from 'vitest';

/** In-memory BroadcastChannel double: instantiates on the same name receive posted messages. */
export class FakeBroadcastChannel {
  static instances: FakeBroadcastChannel[] = [];
  name: string;
  onmessage: ((event: MessageEvent) => void) | null = null;
  closed = false;
  posted: unknown[] = [];

  constructor(name: string) {
    this.name = name;
    FakeBroadcastChannel.instances.push(this);
  }

  static reset(): void {
    FakeBroadcastChannel.instances = [];
  }

  postMessage(message: unknown): void {
    this.posted.push(message);
    for (const instance of FakeBroadcastChannel.instances) {
      if (instance === this || instance.name !== this.name || instance.closed) continue;
      instance.onmessage?.({ data: message } as MessageEvent);
    }
  }

  close(): void {
    this.closed = true;
  }

  unref(): void {}
}

/** Resets recorded instances and stubs `globalThis.BroadcastChannel` with the shared fake. */
export function installFakeBroadcastChannel(): typeof FakeBroadcastChannel {
  FakeBroadcastChannel.reset();
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
  return FakeBroadcastChannel;
}
