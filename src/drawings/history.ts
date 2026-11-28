/** Snapshot-based undo/redo (states are immutable strings). */
export class History {
  private stack: string[] = [];
  private i = -1;
  constructor(private readonly limit = 100) {}

  reset(initial: string): void {
    this.stack = [initial];
    this.i = 0;
  }

  /** record a new state; no-op if identical to the current one */
  push(state: string): void {
    if (this.stack[this.i] === state) return;
    this.stack = this.stack.slice(0, this.i + 1);
    this.stack.push(state);
    if (this.stack.length > this.limit + 1) this.stack.shift();
    this.i = this.stack.length - 1;
  }

  get canUndo(): boolean {
    return this.i > 0;
  }
  get canRedo(): boolean {
    return this.i < this.stack.length - 1;
  }

  undo(): string | null {
    if (!this.canUndo) return null;
    this.i--;
    return this.stack[this.i];
  }

  redo(): string | null {
    if (!this.canRedo) return null;
    this.i++;
    return this.stack[this.i];
  }
}
