// Lifecycle: the registry later items add their components to (config, store, ESA engine,
// monitors, socket server; STEP-1-PLAN §1 "Startup order", "Shutdown"). start() runs each
// component's start in registration order, one at a time; stop() runs the started ones' stops
// in reverse, each at most once however often stop() is called.

import { log } from '../util/log.ts';

export interface Component {
  name: string;
  start: () => void | Promise<void>;
  stop: () => void | Promise<void>;
}

export class Lifecycle {
  private readonly components: Component[] = [];
  private readonly started: Component[] = [];
  private stopping: Promise<void> | undefined;

  register(c: Component): void {
    if (this.stopping) throw new Error(`register ${c.name}: lifecycle already stopping`);
    this.components.push(c);
  }

  async start(): Promise<void> {
    for (const c of this.components) {
      if (this.stopping) return;
      try {
        await c.start();
      } catch (error) {
        log('error', 'component start failed', { component: c.name, error });
        await this.stop().catch(() => undefined);
        throw error;
      }
      this.started.push(c);
    }
  }

  stop(): Promise<void> {
    this.stopping ??= this.runStops();
    return this.stopping;
  }

  private async runStops(): Promise<void> {
    const errors: unknown[] = [];
    while (this.started.length > 0) {
      const c = this.started.pop() as Component;
      try {
        await c.stop();
      } catch (error) {
        log('error', 'component stop failed', { component: c.name, error });
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, `${errors.length} components failed to stop`);
  }
}
