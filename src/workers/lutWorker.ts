/// <reference lib="webworker" />

import { parseCubeLut, type CubeLut } from "../utils/lut";

type LutWorkerResult =
  { lut: CubeLut; error?: never } | { lut?: never; error: string };

const workerScope = self as unknown as DedicatedWorkerGlobalScope;

workerScope.onmessage = (event: MessageEvent<string>) => {
  try {
    const lut = parseCubeLut(event.data);
    const result: LutWorkerResult = { lut };
    workerScope.postMessage(result, [lut.data.buffer as ArrayBuffer]);
  } catch (error) {
    const result: LutWorkerResult = {
      error: error instanceof Error ? error.message : String(error),
    };
    workerScope.postMessage(result);
  }
};
