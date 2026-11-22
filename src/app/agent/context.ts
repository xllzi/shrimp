import type { Message } from "./types.ts";
import type { ModelConfig } from "../../adapter/llm.ts";
import type { ToolDefinition } from "../tools/definitions.ts";

export function contextInject(query: string, context: string): string {
    return context + "\n" + query
}

export interface Context {
	model: ModelConfig;
	systemPrompt?: string;
	messages: Message[];
	tools?: ToolDefinition[];
}
