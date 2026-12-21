/**
 * In-memory task / escrow engine behind the MCP tool surface.
 *
 * Semantics intentionally mirror the author's dataquest-task-lifecycle and
 * escrow-state-machine-ts projects (named lifecycle events, integer-cent
 * amounts, fee quotes in basis points), but this implementation is fully
 * self-contained: no cross-repository imports, no persistence.
 */

export type TaskState =
  | "DRAFT"
  | "OPEN"
  | "IN_PROGRESS"
  | "IN_REVIEW"
  | "APPROVED"
  | "PAID"
  | "CANCELLED";

export type TaskEvent = "publish" | "start" | "submit" | "approve" | "pay" | "cancel";

export interface TaskHistoryEntry {
  seq: number;
  event: TaskEvent | "create";
  from: TaskState | null;
  to: TaskState;
}

export interface Task {
  id: string;
  title: string;
  state: TaskState;
  amountCents: number;
  currency: string;
  history: TaskHistoryEntry[];
}

export interface EscrowQuote {
  amountCents: number;
  feeBps: number;
  feeCents: number;
  totalCents: number;
  currency: string;
}

export type SettlementState = "not_payable" | "payable" | "settled" | "cancelled";

export interface SettlementStatus {
  taskId: string;
  taskState: TaskState;
  settlement: SettlementState;
  amountCents: number;
  currency: string;
}

export class EngineError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "EngineError";
    this.code = code;
  }
}

const TRANSITIONS: Record<TaskEvent, Partial<Record<TaskState, TaskState>>> = {
  publish: { DRAFT: "OPEN" },
  start: { OPEN: "IN_PROGRESS" },
  submit: { IN_PROGRESS: "IN_REVIEW" },
  approve: { IN_REVIEW: "APPROVED" },
  pay: { APPROVED: "PAID" },
  cancel: {
    DRAFT: "CANCELLED",
    OPEN: "CANCELLED",
    IN_PROGRESS: "CANCELLED",
    IN_REVIEW: "CANCELLED",
    APPROVED: "CANCELLED",
  },
};

export const TASK_EVENTS = Object.keys(TRANSITIONS) as TaskEvent[];

/**
 * Events the transition table allows from a state, in TASK_EVENTS order.
 * Terminal states (PAID, CANCELLED) allow none. Derived from the same
 * table `advanceTask` enforces, so prompt/resource views cannot drift
 * from the enforced lifecycle.
 */
export function allowedEventsForState(state: TaskState): TaskEvent[] {
  return TASK_EVENTS.filter((event) => TRANSITIONS[event][state] !== undefined);
}

function assertAmountCents(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new EngineError("VALIDATION", `${field} must be a non-negative integer number of cents`);
  }
}

function copyTask(task: Task): Task {
  return { ...task, history: task.history.map((h) => ({ ...h })) };
}

export class AgentToolsEngine {
  private readonly tasks = new Map<string, Task>();
  private counter = 0;

  createTask(input: { title: string; amountCents: number; currency?: string }): Task {
    if (typeof input.title !== "string" || input.title.trim() === "") {
      throw new EngineError("VALIDATION", "title must be a non-empty string");
    }
    assertAmountCents(input.amountCents, "amountCents");
    const currency = input.currency ?? "USD";
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new EngineError("VALIDATION", "currency must be a three-letter uppercase code");
    }
    this.counter += 1;
    const id = `task-${this.counter}`;
    const task: Task = {
      id,
      title: input.title,
      state: "DRAFT",
      amountCents: input.amountCents,
      currency,
      history: [{ seq: 1, event: "create", from: null, to: "DRAFT" }],
    };
    this.tasks.set(id, task);
    return copyTask(task);
  }

  advanceTask(id: string, event: TaskEvent): Task {
    const task = this.tasks.get(id);
    if (!task) throw new EngineError("NOT_FOUND", `unknown task id: ${id}`);
    const next = TRANSITIONS[event]?.[task.state];
    if (!next) {
      throw new EngineError(
        "INVALID_TRANSITION",
        `event ${event} is not allowed from state ${task.state}`,
      );
    }
    const from = task.state;
    task.state = next;
    task.history.push({ seq: task.history.length + 1, event, from, to: next });
    return copyTask(task);
  }

  getTask(id: string): Task {
    const task = this.tasks.get(id);
    if (!task) throw new EngineError("NOT_FOUND", `unknown task id: ${id}`);
    return copyTask(task);
  }

  taskCount(): number {
    return this.tasks.size;
  }

  /** Defensive copies of every task, in creation order. */
  listTasks(): Task[] {
    return [...this.tasks.values()].map(copyTask);
  }

  /**
   * Quote an escrow deposit. The fee is charged on top of the amount and
   * rounded up to the next cent, so the quoted fee never under-collects:
   * feeCents = ceil(amountCents * feeBps / 10000), integer math only.
   */
  quoteEscrow(input: { amountCents: number; feeBps?: number; currency?: string }): EscrowQuote {
    assertAmountCents(input.amountCents, "amountCents");
    const feeBps = input.feeBps ?? 250;
    if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10000) {
      throw new EngineError("VALIDATION", "feeBps must be an integer between 0 and 10000");
    }
    const currency = input.currency ?? "USD";
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new EngineError("VALIDATION", "currency must be a three-letter uppercase code");
    }
    const feeCents = Math.floor((input.amountCents * feeBps + 9999) / 10000);
    return {
      amountCents: input.amountCents,
      feeBps,
      feeCents,
      totalCents: input.amountCents + feeCents,
      currency,
    };
  }

  settlementStatus(taskId: string): SettlementStatus {
    const task = this.getTask(taskId);
    const settlement: SettlementState =
      task.state === "PAID"
        ? "settled"
        : task.state === "APPROVED"
          ? "payable"
          : task.state === "CANCELLED"
            ? "cancelled"
            : "not_payable";
    return {
      taskId: task.id,
      taskState: task.state,
      settlement,
      amountCents: task.amountCents,
      currency: task.currency,
    };
  }
}
