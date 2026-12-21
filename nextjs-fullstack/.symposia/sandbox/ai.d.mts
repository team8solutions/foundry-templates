// Types for #sandbox/ai.

/** The AI call did not succeed. The message is safe to show to a visitor. */
export declare class AIError extends Error {
  /** The HTTP status of the failed request, when there was one. */
  status?: number;
}
export interface AskOptions {
  system?: string;
  /** Defaults to the model the app's owner chose, else the company's default model: the gateway gives it, so a change applies at once. */
  model?: string;
  maxTokens?: number;
  /** Your own user id, if the app has sign-in: hashed, and used only to share the app's rate limit. */
  visitor?: string;
}
/** Send one question and return the answer as text. Server code only. */
export declare function ask(prompt: string, options?: AskOptions): Promise<string>;
