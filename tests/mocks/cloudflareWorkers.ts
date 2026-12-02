export class DurableObject {
  ctx: unknown;
  env: unknown;
  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx;
    this.env = env;
  }
}

export class RpcTarget {}
export class WorkerEntrypoint {}
export class WorkflowEntrypoint {}
export const exports = {};
export const tracing = undefined;
export const env = {};
export const waitUntil = (_promise: Promise<unknown>): void => {};
