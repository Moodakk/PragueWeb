/** Binary min-heap of (key: float64, value: int32) with lazy deletion semantics left to the caller. */
export class MinHeap {
  constructor(capacity = 1024) {
    this.keys = new Float64Array(capacity);
    this.vals = new Int32Array(capacity);
    this.size = 0;
  }

  clear() { this.size = 0; }

  push(key, val) {
    if (this.size === this.keys.length) {
      const k = new Float64Array(this.size * 2); k.set(this.keys); this.keys = k;
      const v = new Int32Array(this.size * 2); v.set(this.vals); this.vals = v;
    }
    const keys = this.keys; const vals = this.vals;
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= key) break;
      keys[i] = keys[p]; vals[i] = vals[p];
      i = p;
    }
    keys[i] = key; vals[i] = val;
  }

  /** Removes the minimum; read it from topKey/topVal before calling. */
  pop() {
    const keys = this.keys; const vals = this.vals;
    const n = --this.size;
    if (n === 0) return;
    const key = keys[n]; const val = vals[n];
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= n) break;
      if (c + 1 < n && keys[c + 1] < keys[c]) c++;
      if (keys[c] >= key) break;
      keys[i] = keys[c]; vals[i] = vals[c];
      i = c;
    }
    keys[i] = key; vals[i] = val;
  }

  get topKey() { return this.keys[0]; }
  get topVal() { return this.vals[0]; }
}
