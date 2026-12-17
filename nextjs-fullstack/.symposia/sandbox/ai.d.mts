// Types for #sandbox/ai.

/** The AI call did not succeed. The message is safe to show to a visitor. */
export declare class AIError extends Error {}
export interface AskOptions {
  system?: string;
  /** Defaults to the company's default model. */
  model?: string;
  maxTokens?: number;
  /** Your own user id, if the app has sign-in: hashed, and used only to share the app's rate limit. */
  visitor?: string;
}
/** Send one question and return the answer as text. Server code only. */
export declare function ask(prompt: string, options?: AskOptions): Promise<string>;
