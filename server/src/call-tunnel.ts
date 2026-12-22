/**
 * Keeps the public tunnel open only while a call needs it
 * (fork-only, see docs/fork/changes/004-call-security.md).
 *
 * Every call takes a lease; the tunnel closes shortly after the last one is
 * released, so this machine has no public address between calls.
 */

export class CallTunnel {
  private leases = 0;
  private url: string | null = null;
  private lingerTimer: ReturnType<typeof setTimeout> | null = null;
  /** Opening and closing run one at a time, in order */
  private work: Promise<unknown> = Promise.resolve();

  constructor(
    private openTunnel: () => Promise<string>,
    private closeTunnel: () => Promise<void>,
    /** Leaves time to answer the provider's last webhook */
    private lingerMs = 5000
  ) {}

  /** Opens the tunnel if needed. Call `release` exactly when the call is over (repeat calls are ignored). */
  async acquire(): Promise<{ url: string; release: () => void }> {
    this.leases++;
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    this.lingerTimer = null;

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.leases--;
      if (this.leases > 0) return;
      this.lingerTimer = setTimeout(() => void this.closeIfIdle(), this.lingerMs);
    };

    try {
      const url = await this.enqueue(async () => (this.url ??= await this.open()));
      return { url, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  /** The provider gave the tunnel a new address after a reconnect */
  urlChanged(url: string): void {
    if (this.url) this.url = url;
  }

  isOpen(): boolean {
    return this.url !== null;
  }

  async shutdown(): Promise<void> {
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    this.leases = 0;
    await this.closeIfIdle();
  }

  private async open(): Promise<string> {
    try {
      return await this.openTunnel();
    } catch (error) {
      await this.closeTunnel().catch(() => {});  // don't leave a half-open tunnel retrying
      throw error;
    }
  }

  private closeIfIdle(): Promise<void> {
    return this.enqueue(async () => {
      if (this.leases > 0 || !this.url) return;
      this.url = null;
      try {
        await this.closeTunnel();
        console.error('[tunnel] Closed: no active calls');
      } catch (error) {
        console.error('[tunnel] Close failed:', error);
      }
    });
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const result = this.work.then(job);
    this.work = result.catch(() => {});
    return result;
  }
}
