/**
 * Small reactive values. A `signal` holds a value; an `effect` runs a
 * function, notes every signal it read and runs again, on the next
 * microtask, once one of them changes.
 */
export interface ReadonlySignal<T> {
  /** The value, without following it. */
  peek: () => T;
  /** The value; reading it inside an effect makes the effect follow it. */
  readonly value: T;
}

export interface Signal<T> extends ReadonlySignal<T> {
  /** Sets the value from the one it holds, without following it. */
  update: (next: (value: T) => T) => void;
  value: T;
}

/** What an effect may return: run before it runs again, and when it stops. */
// biome-ignore lint/suspicious/noConfusingVoidType: callbacks returning nothing are typed void
export type Cleanup = (() => void) | undefined | void;

interface Observer {
  readonly sources: Set<Set<Observer>>;
  stale: () => void;
}

interface Effect extends Observer {
  order: number;
  run: () => void;
}

let running: Observer | undefined;
let began = 0;
let collecting: { starts: (() => void)[]; stops: (() => void)[] } | undefined;
const queued = new Set<Effect>();
let scheduled = false;

const flush = () => {
  scheduled = false;
  for (let runs = 0; queued.size > 0; runs += 1) {
    if (runs > 10_000) {
      queued.clear();
      throw new Error('signal: effects keep changing what they read');
    }
    let next: Effect | undefined;
    for (const eff of queued) {
      if (!next || eff.order < next.order) {
        next = eff;
      }
    }
    queued.delete(next as Effect);
    next?.run();
  }
};

const notify = (observers: Set<Observer>) => {
  for (const observer of [...observers]) {
    if (observer !== running) {
      observer.stale();
    }
  }
  if (!scheduled && queued.size > 0) {
    scheduled = true;
    queueMicrotask(flush);
  }
};

const track = (observers: Set<Observer>) => {
  if (running) {
    observers.add(running);
    running.sources.add(observers);
  }
};

const forget = (observer: Observer) => {
  for (const source of observer.sources) {
    source.delete(observer);
  }
  observer.sources.clear();
};

const runAs = <T>(observer: Observer | undefined, read: () => T): T => {
  const outer = running;
  running = observer;
  try {
    return read();
  } finally {
    running = outer;
  }
};

export const signal = <T>(initial: T): Signal<T> => {
  let value = initial;
  const observers = new Set<Observer>();
  const set = (next: T) => {
    if (!Object.is(next, value)) {
      value = next;
      notify(observers);
    }
  };
  return {
    peek: () => value,
    update: (next) => set(next(value)),
    get value() {
      track(observers);
      return value;
    },
    set value(next) {
      set(next);
    },
  };
};

export const untracked = <T>(read: () => T): T => runAs(undefined, read);

export const effect = (run: () => Cleanup) => {
  let cleanup: Cleanup;
  let stopped = false;
  const self: Effect = {
    order: 0,
    run: () => {
      if (stopped) {
        return;
      }
      if (typeof cleanup === 'function') cleanup();
      forget(self);
      cleanup = runAs(self, run);
    },
    sources: new Set(),
    stale: () => {
      queued.add(self);
    },
  };
  const start = () => {
    began += 1;
    self.order = began;
    self.run();
  };
  const stop = () => {
    stopped = true;
    queued.delete(self);
    if (typeof cleanup === 'function') cleanup();
    cleanup = undefined;
    forget(self);
  };
  if (collecting) {
    collecting.stops.push(stop);
    collecting.starts.push(start);
  } else {
    start();
  }
  return stop;
};

export const onMount = (run: () => Cleanup) => effect(() => untracked(run));

export const onCleanup = (run: () => void) => effect(() => run);

const same = (a: unknown, b: unknown) =>
  Array.isArray(a) && Array.isArray(b)
    ? a.length === b.length && a.every((item, index) => Object.is(item, b[index]))
    : Object.is(a, b);

export const watch = <T>(source: () => T, run: () => Cleanup) => {
  let last: { value: T } | undefined;
  let cleanup: Cleanup;
  const end = () => {
    if (typeof cleanup === 'function') cleanup();
    cleanup = undefined;
  };
  const stop = effect(() => {
    const next = source();
    if (last && same(last.value, next)) {
      return;
    }
    last = { value: next };
    end();
    cleanup = untracked(run);
  });
  collecting?.stops.push(end);
  return () => {
    stop();
    end();
  };
};

export const computed = <T>(compute: () => T): ReadonlySignal<T> => {
  let value: T;
  let dirty = true;
  const observers = new Set<Observer>();
  const self: Observer = {
    sources: new Set(),
    stale: () => {
      if (!dirty) {
        dirty = true;
        notify(observers);
      }
    },
  };
  const fresh = () => {
    if (dirty) {
      forget(self);
      value = runAs(self, compute);
      dirty = false;
    }
    return value;
  };
  return {
    peek: fresh,
    get value() {
      track(observers);
      return fresh();
    },
  };
};

export const collect = <T>(setup: () => T): [T, () => void, () => void] => {
  const outer = collecting;
  const own: NonNullable<typeof collecting> = { starts: [], stops: [] };
  collecting = own;
  try {
    const made = setup();
    return [
      made,
      () => {
        for (const stop of own.stops.splice(0)) {
          stop();
        }
      },
      () => {
        for (const start of own.starts.splice(0)) {
          start();
        }
      },
    ];
  } finally {
    collecting = outer;
  }
};

interface Followed {
  handed: ((...args: never[]) => unknown) | undefined;
  readonly observers: Set<Observer>;
  readonly reader: Observer;
}

const followedFunctions = new WeakMap<(...args: never[]) => unknown, Followed>();

export const following = <F extends (...args: never[]) => unknown>(run: F): F => {
  let followed = followedFunctions.get(run);
  if (!followed) {
    const made: Followed = {
      handed: undefined,
      observers: new Set(),
      reader: {
        sources: new Set(),
        stale: () => {
          forget(made.reader);
          made.handed = undefined;
          notify(made.observers);
        },
      },
    };
    followed = made;
    followedFunctions.set(run, made);
  }
  track(followed.observers);
  if (!followed.handed) {
    const { reader } = followed;
    followed.handed = (...args: never[]) => runAs(reader, () => run(...args));
  }
  return followed.handed as F;
};
