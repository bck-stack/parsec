/** Makes the proof about hidden limits. What it is about goes in here and nowhere else. */
import { groth16 } from "snarkjs";

self.onmessage = async (e: MessageEvent<{ inputs: Record<string, string | string[]>; circuit: ArrayBuffer; key: ArrayBuffer }>) => {
  const { inputs, circuit, key } = e.data;
  try {
    // One thread: more of them would have to be started from code made at run time, which the page forbids.
    const { proof } = await groth16.fullProve(inputs, new Uint8Array(circuit), new Uint8Array(key), undefined, undefined, { singleThread: true });
    self.postMessage({ proof });
  } catch (err) {
    self.postMessage({ error: err instanceof Error ? err.message : String(err) });
  }
};
