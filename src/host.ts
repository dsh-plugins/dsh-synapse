import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { renderAgentInstructions } from "@deepseek-ai/dsh-agent-instructions";
import { createPatchAPI, type PatchAPI } from "./patch.js";

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    "dsh-synapse": {
      readonly kind: "dsh-synapse";
      readonly batchId?: string;
      readonly origin?: string;
    };
  }
}

export interface CordisContextLike {
  baseUrl?: string;
  logger?: {
    info?(...args: unknown[]): void;
    warn?(...args: unknown[]): void;
    error?(...args: unknown[]): void;
  };
  effect?(fn: () => (() => void) | Promise<void> | void): unknown;
  get?(name: string): any;
  on?(name: string, listener: (...args: any[]) => any, options?: { prepend?: boolean }): () => void;
}

export interface SynapseHost {
  services: { get(name: string): any };
  patch: PatchAPI;
  llm: { createUserMessage: typeof createUserMessage };
  dsh: { agentInstructions: { renderAgentInstructions: typeof renderAgentInstructions } };
}

export function createHostAPI(ctx: CordisContextLike): SynapseHost {
  return {
    services: { get: (name: string) => ctx.get?.(name) },
    patch: createPatchAPI(),
    llm: { createUserMessage },
    dsh: { agentInstructions: { renderAgentInstructions } },
  };
}
