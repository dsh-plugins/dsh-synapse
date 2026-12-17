/** Self-contained method patching utility for host lifecycle handles. */
export interface PatchHandle {
  dispose(): void;
  readonly active: boolean;
  readonly original: unknown;
}

export interface PatchOptions {
  id?: string;
}

export interface PatchAPI {
  method<T extends object, K extends keyof T>(
    target: T,
    key: K,
    wrap: (original: T[K]) => T[K],
    options?: PatchOptions,
  ): PatchHandle;
}

export function patchMethod<T extends object, K extends keyof T>(
  target: T,
  key: K,
  wrap: (original: T[K]) => T[K],
): PatchHandle {
  if (target === null || !["object", "function"].includes(typeof target)) {
    throw new TypeError("patchMethod: target must be an object");
  }
  if (typeof wrap !== "function") {
    throw new TypeError("patchMethod: wrap must be a function");
  }
  const object = target as Record<PropertyKey, unknown>;
  const hadOwn = Object.prototype.hasOwnProperty.call(object, key);
  const originalDescriptor = hadOwn ? Object.getOwnPropertyDescriptor(object, key) : undefined;
  const original = object[key];
  if (typeof original !== "function") {
    throw new TypeError(`patchMethod: ${String(key)} is ${typeof original}, not a function`);
  }
  const implementation = wrap(original as T[K]);
  if (typeof implementation !== "function") {
    throw new TypeError("patchMethod: wrap must return a function");
  }
  let active = true;
  const wrapper = new Proxy(original, {
    apply(_target, self, args) {
      return Reflect.apply(active ? (implementation as Function) : original, self, args);
    },
    construct(_target, args, newTarget) {
      return Reflect.construct(active ? (implementation as Function) : original, args, newTarget);
    },
  });
  try {
    object[key] = wrapper;
  } catch (cause) {
    throw new Error("patchMethod: property is read-only or frozen", { cause });
  }
  if (object[key] !== wrapper) {
    throw new Error("patchMethod: property is not writable");
  }
  return {
    get active() {
      return active;
    },
    get original() {
      return original;
    },
    dispose() {
      if (!active) return;
      active = false;
      if (object[key] !== wrapper) return;
      if (hadOwn && originalDescriptor) {
        Object.defineProperty(object, key, originalDescriptor);
      } else {
        delete object[key];
      }
    },
  };
}

export function createPatchAPI(): PatchAPI {
  return {
    method: (target, key, wrap) => patchMethod(target, key, wrap),
  };
}
