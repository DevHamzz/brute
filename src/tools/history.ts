import { formatHits, searchHistory } from "../data/history.js";
import { num, str, type Tool } from "./types.js";

export const historyTools: Tool[] = [
  {
    name: "search_history",
    description:
      "Search everything the user and BRUTE said in past conversations (and the saved notes). Use it for questions like 'what was that flight I looked up last week?' or 'what did I ask you about the invoice?'. Returns the best matches with dates.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords to look for" },
        days: { type: "number", description: "Only look this many days back (optional)" },
        limit: { type: "number", description: "Max results (default 8)" },
      },
      required: ["query"],
    },
    async run(a) {
      const days = a?.days === undefined ? undefined : Math.max(1, num(a, "days", 30));
      return formatHits(searchHistory(str(a, "query"), { days, limit: num(a, "limit", 8) }));
    },
  },
];
