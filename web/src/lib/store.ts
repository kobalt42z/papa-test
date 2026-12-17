// localStorage wrapper, same keys as the reference phone ("phone.*").
// The password is never passed to this module.
export const store = {
  get<T>(k: string, d: T): T {
    try {
      const v = localStorage.getItem('phone.' + k);
      return v == null ? d : (JSON.parse(v) as T);
    } catch {
      return d;
    }
  },
  set(k: string, v: unknown): void {
    try {
      localStorage.setItem('phone.' + k, JSON.stringify(v));
    } catch {
      /* storage full or blocked: ignore, like the reference */
    }
  },
};
