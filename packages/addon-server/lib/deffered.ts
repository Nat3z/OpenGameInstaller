import { formatError } from '@ogi-sdk/errors';
import { createLogger, LOGGER_PREFIXES } from '@ogi-sdk/logger';
import { Effect, Fiber } from 'effect';

const logger = createLogger(LOGGER_PREFIXES.addonServer);

export class DeferrableTask {
  public finished = false;
  public id = Math.random().toString(36).substring(7);
  public readonly addonOwner: string;
  public logs: string[] = [];
  public progress = 0;
  public failed: string | undefined;

  public constructor(
    private readonly task: () => Effect.Effect<unknown, unknown>,
    addonOwner: string
  ) {
    this.addonOwner = addonOwner;
  }

  public run(): Effect.Effect<void> {
    return this.task().pipe(
      Effect.tap(() =>
        Effect.gen(this, function* () {
          this.finished = true;
          yield* logger.info('task finished', this.id);
        })
      ),
      Effect.catchAll((error) =>
        Effect.sync(() => {
          this.failed = formatError(error);
          this.finished = true;
        })
      ),
      Effect.asVoid
    );
  }
}

export class DeferredTasksManager {
  private readonly tasks: Record<string, DeferrableTask> = {};
  private readonly fibers = new Map<string, Fiber.RuntimeFiber<void, never>>();

  public getTasks(): Record<string, DeferrableTask> {
    return this.tasks;
  }

  /** Lists a task without running it. */
  public addTask(task: DeferrableTask): Effect.Effect<void> {
    return Effect.sync(() => {
      this.tasks[task.id] = task;
    });
  }

  /** Starts a task and retains its fiber until removal or server shutdown. */
  public startTask(task: DeferrableTask): Effect.Effect<void> {
    return Effect.gen(this, function* () {
      yield* this.addTask(task);
      const fiber = yield* Effect.forkDaemon(task.run());
      this.fibers.set(task.id, fiber);
      fiber.addObserver(() => this.fibers.delete(task.id));
    });
  }

  /** Ends the running tasks of an addon that disconnected: no update can come. */
  public failOwned(addonOwner: string): void {
    for (const task of Object.values(this.tasks)) {
      if (task.addonOwner !== addonOwner || task.finished) continue;
      task.failed = 'Addon disconnected';
      task.finished = true;
    }
  }

  public removeTask(id: string): Effect.Effect<void> {
    return Effect.gen(this, function* () {
      const fiber = this.fibers.get(id);
      if (fiber) yield* Fiber.interrupt(fiber);
      this.fibers.delete(id);
      delete this.tasks[id];
    });
  }

  public shutdown(): Effect.Effect<void> {
    return Effect.gen(this, function* () {
      yield* Effect.forEach(this.fibers.values(), Fiber.interrupt, {
        concurrency: 'unbounded',
        discard: true,
      });
      this.fibers.clear();
      for (const id of Object.keys(this.tasks)) delete this.tasks[id];
    });
  }
}
