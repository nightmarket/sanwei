export class InputClass {
  isSingleton = true;

  #keys: Record<string, boolean> = {};
  #callbacks: Record<string, (() => void)[]> = {};
  #attached = false;

  #onKeyDown = (e: KeyboardEvent) => {
    this.#keys[e.key] = true;
    const callbacks = this.#callbacks[e.key];
    if (callbacks) for (const callback of callbacks) callback();
  };

  #onKeyUp = (e: KeyboardEvent) => {
    this.#keys[e.key] = false;
  };

  #attach() {
    if (this.#attached || typeof window === "undefined") return;
    this.#attached = true;
    window.addEventListener("keydown", this.#onKeyDown);
    window.addEventListener("keyup", this.#onKeyUp);
  }

  isKeyDown(key: string): boolean {
    this.#attach();
    return !!this.#keys[key];
  }

  subscribe(key: string, callback: () => void) {
    this.#attach();
    this.#callbacks[key] = [...(this.#callbacks[key] ?? []), callback];
  }

  unsubscribe(key: string, callback?: () => void) {
    this.#callbacks[key] = callback ? (this.#callbacks[key]?.filter((cb) => cb !== callback) ?? []) : [];
  }

  /** No-op until a consumer reads keys or subscribes, avoiding global key listeners on pages that don't use Input. */
  init() {}

  destroy() {
    if (this.#attached) {
      window.removeEventListener("keydown", this.#onKeyDown);
      window.removeEventListener("keyup", this.#onKeyUp);
      this.#attached = false;
    }
    this.#keys = {};
    this.#callbacks = {};
  }
}

export const Input = new InputClass();
