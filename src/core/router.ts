/**
 * Model router: easy chat goes to a small fast model, everything else to the main model.
 * The decision is a cheap heuristic, and it fails safe: if the fast model ever asks for a tool, the agent re-asks the
 * main model for that step and stays on it for the rest of the turn.
 */
const ACTION =
  /\b(open|send|text|message|whatsapp|telegram|lock|shut\s?down|restart|sleep|click|type|press|run|execute|install|download|upload|delete|remove|write|create|make|build|schedule|remind|screenshot|screen|look at|browse|search|google|find|check|book|buy|order|post|email|mail|file|folder|directory|clipboard|volume|mute|play|pause|kill|close|start|stop|set|turn|plan|fix|code|script|undo|remember|forget|read|list|save|move|copy|rename|call|ping|watch|monitor|every|daily|weekly|when)\b/i;

export function looksSimple(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 200) return false;
  if (t.split("\n").length > 2) return false;
  if (/(https?:\/\/|www\.|[a-z]:\\|~\/|\/\w+\/)/i.test(t)) return false; // URLs and paths mean real work
  if (t.startsWith("/")) return false;
  return !ACTION.test(t);
}

export interface RouteInput {
  strong: string;
  fast: string;
  /** The user's text for the first step of a turn; undefined for follow-up steps. */
  firstStepText?: string;
  /** Once escalated, stay on the strong model for the rest of the turn. */
  escalated: boolean;
}

export function routeModel(i: RouteInput): { model: string; routed: boolean } {
  if (!i.fast || i.escalated || i.firstStepText === undefined) return { model: i.strong, routed: false };
  return looksSimple(i.firstStepText) ? { model: i.fast, routed: true } : { model: i.strong, routed: false };
}
