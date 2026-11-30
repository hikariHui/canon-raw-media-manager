import type { CubeLut } from "./lut";

type LutWorkerResult =
  { lut: CubeLut; error?: never } | { lut?: never; error: string };

let activeCancel: (() => void) | null = null;

export function cancelCubeLutParsing() {
  const cancel = activeCancel;
  activeCancel = null;
  cancel?.();
}

/** 每次只解析一个 LUT，新任务会终止旧的 Worker，避免后台堆积。 */
export function parseCubeLutInWorker(source: string): Promise<CubeLut> {
  cancelCubeLutParsing();

  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL("../workers/lutWorker.ts", import.meta.url), {
        type: "module",
      });
    } catch (error) {
      reject(error);
      return;
    }

    let settled = false;
    const finish = (error: unknown, lut?: CubeLut) => {
      if (settled) return;
      settled = true;
      if (activeCancel === cancel) activeCancel = null;
      worker.terminate();
      if (error) reject(error);
      else if (lut) resolve(lut);
    };
    const cancel = () => finish(new Error("LUT 解析已取消"));
    activeCancel = cancel;

    worker.onmessage = (event: MessageEvent<LutWorkerResult>) => {
      if (event.data.error) finish(new Error(event.data.error));
      else finish(null, event.data.lut);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      finish(new Error(event.message || "LUT 后台解析失败"));
    };

    try {
      worker.postMessage(source);
    } catch (error) {
      finish(error);
    }
  });
}
