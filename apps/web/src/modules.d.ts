declare module "snarkjs" {
  export const groth16: {
    fullProve(
      inputs: Record<string, string | string[]>,
      circuit: Uint8Array,
      key: Uint8Array,
      logger?: undefined,
      witnessOptions?: undefined,
      proverOptions?: { singleThread?: boolean }
    ): Promise<{ proof: { pi_a: string[]; pi_b: string[][]; pi_c: string[] }; publicSignals: string[] }>;
  };
}

declare module "*?url" {
  const url: string;
  export default url;
}
